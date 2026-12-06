//! The control channel: a WebSocket to the registry that says who this instance is (`Hello`), how it is
//! doing every 10 s (`Report`), and hears which network it is in (`Welcome`), or the code to claim it
//! with (`Unclaimed`). Players never depend on it: when it drops, it connects again with backoff.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use connect_wire::registry::{FromConnector, FromRegistry, Labels, Load};
use futures_util::{SinkExt, StreamExt};
use iroh::{Endpoint, SecretKey};
use reqwest::Url;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest, http::HeaderValue};
use tracing::{info, warn};

use crate::{JoinConfig, Shared, registry};

/// How often the instance reports its load and addresses.
pub const REPORT_EVERY: Duration = Duration::from_secs(10);

/// What the instance says about itself in `Hello`.
pub struct About {
    pub labels: Labels,
    pub platform: String,
    pub version: String,
}

/// How long a control channel must have held for its drop to start the backoff over.
const STEADY: Duration = Duration::from_secs(60);

/// Keeps the control channel open for as long as the connector runs. With `join`, an instance outside a
/// network joins with its token first, and again whenever the registry says it waits to be claimed.
pub async fn run(base: Url, key: SecretKey, endpoint: Endpoint, shared: Arc<Shared>, about: About, join: Option<JoinConfig>) {
    let mut backoff = Duration::from_secs(1);
    loop {
        if let Some(join) = &join
            && shared.network.read().expect("network lock").is_none()
        {
            joining(&base, &key, join).await;
        }
        let started = tokio::time::Instant::now();
        match session(&base, &key, &endpoint, &shared, &about, join.as_ref()).await {
            Ok(()) => backoff = Duration::from_secs(1),
            Err(error) => {
                // A channel that held for a while dropped, as a long connection does now and then: it was no
                // failure to back off from. One that drops right away keeps doubling the wait.
                if started.elapsed() >= STEADY {
                    backoff = Duration::from_secs(1);
                }
                warn!("the registry's control channel failed, again in {}s: {error:#}", backoff.as_secs());
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

/// One attempt to join with the token the environment keeps in its file. A refusal is logged with the
/// registry's reason; the instance then waits to be claimed, and tries again with the next code.
async fn joining(base: &Url, key: &SecretKey, join: &JoinConfig) {
    let token = match tokio::fs::read_to_string(&join.token).await {
        Ok(token) => token,
        Err(error) => return warn!("no token to join {} with in {}: {error}", join.network, join.token.display()),
    };
    match registry::join(base, key, &join.network, token.trim()).await {
        Ok(()) => info!(network = %join.network, "joined with the environment's token"),
        Err(error) => warn!("could not join {} with the environment's token: {error:#}", join.network),
    }
}

fn where_to(endpoint: &Endpoint) -> (Option<String>, Vec<String>) {
    let addr = endpoint.addr();
    (
        addr.relay_urls().next().map(ToString::to_string),
        addr.ip_addrs().map(ToString::to_string).collect(),
    )
}

fn report(endpoint: &Endpoint, shared: &Shared, about: Option<&About>) -> Result<Message> {
    let load = shared.load();
    let (relay, addrs) = where_to(endpoint);
    let message = match about {
        Some(about) => FromConnector::Hello {
            labels: about.labels.clone(),
            platform: about.platform.clone(),
            version: about.version.clone(),
            load,
            relay,
            addrs,
        },
        None => FromConnector::Report { load, relay, addrs },
    };
    Ok(Message::text(serde_json::to_string(&message)?))
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Opens the control channel to the registry at `base`, over TLS for `https`.
async fn connect(base: &Url, key: &SecretKey) -> Result<Socket> {
    let mut url = base.join("v1/connect")?;
    url.set_scheme(if url.scheme() == "https" { "wss" } else { "ws" })
        .ok()
        .context("registry URL")?;
    let mut request = url.as_str().into_client_request()?;
    for (name, value) in registry::proof(key) {
        request.headers_mut().insert(name, HeaderValue::from_str(&value)?);
    }
    let tls = tokio_tungstenite::Connector::Rustls(registry::tls());
    let (socket, _) = tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(tls))
        .await
        .context("connecting to the registry")?;
    Ok(socket)
}

/// One connection, until it closes. `Ok` when the registry closed it on purpose (the instance joined a network).
async fn session(base: &Url, key: &SecretKey, endpoint: &Endpoint, shared: &Shared, about: &About, join: Option<&JoinConfig>) -> Result<()> {
    let mut socket = connect(base, key).await?;
    socket.send(report(endpoint, shared, Some(about))?).await?;
    let mut ticks = tokio::time::interval(REPORT_EVERY);
    ticks.tick().await;
    // Right after start the home relay is not known yet; report it as soon as it is.
    let mut homed = endpoint.addr().relay_urls().next().is_some();
    let mut codes = 0;
    loop {
        tokio::select! {
            _ = ticks.tick() => socket.send(report(endpoint, shared, None)?).await?,
            _ = endpoint.online(), if !homed => {
                homed = true;
                socket.send(report(endpoint, shared, None)?).await?;
            }
            message = socket.next() => match message {
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<FromRegistry>(&text) {
                    Ok(message) => {
                        // Each new code after the first (every 15 min) is the moment to try the token again: it
                        // may have been missing, or the network's rules changed. `run` tried just before the first.
                        if let (FromRegistry::Unclaimed { .. }, Some(join)) = (&message, join) {
                            if codes > 0 {
                                let (base, key, join) = (base.clone(), key.clone(), join.clone());
                                tokio::spawn(async move { joining(&base, &key, &join).await });
                            }
                            codes += 1;
                        }
                        heard(shared, message);
                    }
                    Err(error) => warn!("the registry said something this connector does not know: {error}"),
                },
                Some(Ok(Message::Close(frame))) => {
                    return match frame {
                        Some(frame) if u16::from(frame.code) == 4001 => Ok(()),
                        frame => bail!("the registry closed the channel: {frame:?}"),
                    };
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
                None => bail!("the registry closed the channel"),
            },
        }
    }
}

fn heard(shared: &Shared, message: FromRegistry) {
    match message {
        FromRegistry::Unclaimed { code, expires_at } => {
            let minutes = ((expires_at - now_ms()).max(0) + 59_999) / 60_000;
            info!("This instance belongs to no network yet. Claim it within {minutes} min: mk claim {code} --network <network>");
            *shared.claim.lock().expect("claim lock") = Some(code);
            // Waiting to be claimed, it is in no network (any more): it signs no tokens and dials no backends.
            shared.network.write().expect("network lock").take();
            shared.granted.write().expect("granted lock").clear();
        }
        FromRegistry::Joined { network } => info!(network = %*network, "claimed into network"),
        FromRegistry::Bundles { bundles } => {
            shared.bundles.send_replace(Some(bundles));
        }
        FromRegistry::Welcome { network, labels } => {
            info!(network = %*network, "in network");
            shared.claim.lock().expect("claim lock").take();
            *shared.granted.write().expect("granted lock") = labels
                .map(|labels| labels.iter().map(|(key, value)| (key.clone(), value.clone())).collect())
                .unwrap_or_default();
            *shared.network.write().expect("network lock") = Some(network.to_string());
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

/// The load to report when the platform has not reported any: ready, with as many players as sessions.
pub fn default_load(sessions: usize) -> Load {
    Load {
        ready: true,
        players: sessions as i64,
        max_players: 0,
    }
}

#[cfg(test)]
mod tests {
    use tokio::{io::AsyncReadExt, net::TcpListener};

    use super::*;

    #[tokio::test]
    async fn speaks_tls_to_an_https_registry() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base: Url = format!("https://localhost:{}/", listener.local_addr().unwrap().port()).parse().unwrap();
        let key = SecretKey::from_bytes(&[7; 32]);
        let connecting = tokio::spawn(async move { connect(&base, &key).await.map(|_| ()) });
        let accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()).await;
        let Ok(Ok((mut stream, _))) = accepted else {
            panic!("the connector never connected: {:?}", connecting.await.unwrap());
        };
        // A TLS record of type handshake, carrying a ClientHello that names the registry.
        let mut hello = vec![0; 512];
        let read = stream.read(&mut hello).await.unwrap();
        assert_eq!(&hello[..2], &[0x16, 0x03], "not TLS: {:?}", &hello[..read]);
        assert_eq!(hello[5], 0x01, "not a ClientHello");
        assert!(hello[..read].windows(9).any(|window| window == b"localhost"), "no server name");
        drop(stream);
        assert!(connecting.await.unwrap().is_err());
    }
}
