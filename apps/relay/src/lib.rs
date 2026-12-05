//! The relay: takes Java connections, reads the host from the handshake, picks an instance that serves
//! it and passes the bytes to that instance's connector on an iroh stream. It also runs an iroh relay
//! server, the home relay of connectors without a direct path, and dials connectors through it.
//!
//! It understands nothing after the handshake. When no instance is reachable it answers a server list
//! ping with "offline" and a join with a disconnect message.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use connect_wire::{
    handshake::{self, Handshake, Intent},
    preamble::Preamble,
    reply,
};
use iroh::{Endpoint, EndpointId, RelayMode, RelayUrl, endpoint::presets};
use iroh_relay::server::{self as relay_server, RelayUrls};
use minekube_connector::{
    dial::Pool,
    directory::{self, InstanceExt, Route},
};
use tokio::{
    io::AsyncWriteExt,
    net::{TcpListener, TcpStream},
};
use tracing::{debug, info, warn};

/// How long a route answer is used before it is renewed in the background: about as long as an
/// instance that went away still gets players, until the registry pushes changes.
const ROUTE_FRESH: Duration = Duration::from_secs(1);
/// How long a route that places nobody is trusted: a restarting instance is back within this long.
const EMPTY_ROUTE_FRESH: Duration = Duration::from_millis(250);
/// How long opening a stream to an instance may take before the next one is tried.
const OPEN_TIMEOUT: Duration = Duration::from_secs(3);

pub struct Config {
    /// Where players connect (Java TCP).
    pub listen: SocketAddr,
    /// Where the iroh relay server listens (plain HTTP in development).
    pub relay_listen: SocketAddr,
    /// The URL connectors use for this relay; defaults to `http://<relay_listen>`.
    pub relay_url: Option<String>,
    /// The relay's key file, made on first start; its public key is how connectors recognize it.
    pub key: PathBuf,
    pub directory: directory::Shared,
    /// The network whose entry answers hosts the directory does not know (`localhost`, IPs). Development only.
    pub default_network: Option<String>,
}

/// Routes by host, renewed in the background once stale, kept when the directory is unreachable.
#[derive(Default)]
struct Routes {
    entries: Mutex<HashMap<String, (Instant, Option<Route>)>>,
    renewing: Mutex<std::collections::HashSet<String>>,
}

struct Shared {
    directory: directory::Shared,
    default_network: Option<String>,
    routes: Routes,
    pool: Pool,
    streams: AtomicUsize,
}

impl Shared {
    async fn lookup(&self, host: &str) -> Result<Option<Route>> {
        let route = self.directory.route(host).await?;
        match (route, &self.default_network) {
            (None, Some(network)) => self.directory.route(network).await,
            (route, _) => Ok(route),
        }
    }

    /// The route for `host`: from the cache while fresh, the stale answer while a renewal runs, and the
    /// directory for a host seen for the first time. A route that places nobody is asked again after
    /// 250 ms, before answering: the player waits for the instance that is just coming back, not a second.
    async fn route(self: &Arc<Self>, host: &str) -> Result<Option<Route>> {
        let cached = self.routes.entries.lock().expect("routes lock").get(host).cloned();
        let places = |route: &Option<Route>| route.as_ref().is_some_and(|route| route.instances.iter().any(|i| i.takes_players()));
        match cached {
            Some((at, route)) if at.elapsed() < if places(&route) { ROUTE_FRESH } else { EMPTY_ROUTE_FRESH } => Ok(route),
            Some((_, route)) if places(&route) => {
                if self.routes.renewing.lock().expect("renewing lock").insert(host.to_string()) {
                    let shared = self.clone();
                    let host = host.to_string();
                    tokio::spawn(async move {
                        match shared.lookup(&host).await {
                            Ok(route) => {
                                shared.routes.entries.lock().expect("routes lock").insert(host.clone(), (Instant::now(), route));
                            }
                            Err(error) => warn!(%host, "renewing the route failed, keeping the last one: {error:#}"),
                        }
                        shared.routes.renewing.lock().expect("renewing lock").remove(&host);
                    });
                }
                Ok(route)
            }
            _ => {
                let route = self.lookup(host).await?;
                self.routes
                    .entries
                    .lock()
                    .expect("routes lock")
                    .insert(host.to_string(), (Instant::now(), route.clone()));
                Ok(route)
            }
        }
    }
}

/// A running relay.
pub struct Relay {
    pub listen: SocketAddr,
    pub relay_url: RelayUrl,
    pub id: EndpointId,
    shared: Arc<Shared>,
    endpoint: Endpoint,
    server: relay_server::Server,
    accept: tokio::task::JoinHandle<()>,
}

impl Relay {
    pub async fn start(config: Config) -> Result<Self> {
        let key = minekube_connector::key::load_or_create(&config.key)?;

        let http = std::net::TcpListener::bind(config.relay_listen).with_context(|| format!("binding {}", config.relay_listen))?;
        let relay_url: RelayUrl = config
            .relay_url
            .clone()
            .unwrap_or_else(|| format!("http://{}", http.local_addr().expect("bound")))
            .parse()
            .context("relay URL")?;
        let mut relay = relay_server::RelayConfig::from_http_listener(http)?;
        relay.relay_urls = Some(RelayUrls::new([relay_url.clone()]).context("relay URL")?);
        let mut server_config = relay_server::ServerConfig::default();
        server_config.relay = Some(relay);
        let server = relay_server::Server::spawn(server_config).await.context("starting the iroh relay server")?;

        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .transport_config(minekube_connector::transport())
            .relay_mode(RelayMode::custom([relay_url.clone()]))
            .bind()
            .await
            .context("binding the iroh endpoint")?;
        let listener = TcpListener::bind(config.listen).await.with_context(|| format!("binding {}", config.listen))?;
        let listen = listener.local_addr()?;
        let shared = Arc::new(Shared {
            directory: config.directory,
            default_network: config.default_network,
            routes: Routes::default(),
            pool: Pool::new(endpoint.clone()),
            streams: AtomicUsize::new(0),
        });
        let accept = tokio::spawn(accept(listener, shared.clone()));
        info!(%listen, relay = %relay_url, id = %endpoint.id(), "relay started");
        Ok(Self {
            listen,
            relay_url,
            id: endpoint.id(),
            shared,
            endpoint,
            server,
            accept,
        })
    }

    /// Tells iroh the network changed (new addresses, a new uplink), as the OS would.
    pub async fn network_change(&self) {
        self.endpoint.network_change().await
    }

    /// Player streams open right now.
    pub fn streams(&self) -> usize {
        self.shared.streams.load(Ordering::Relaxed)
    }

    pub async fn stop(self) {
        self.accept.abort();
        self.endpoint.close().await;
        let _ = self.server.shutdown().await;
    }
}

async fn accept(listener: TcpListener, shared: Arc<Shared>) {
    loop {
        match listener.accept().await {
            Ok((stream, client)) => {
                let shared = shared.clone();
                tokio::spawn(async move {
                    if let Err(error) = player(shared, stream, client).await {
                        debug!(%client, "connection ended: {error:#}");
                    }
                });
            }
            Err(error) => {
                warn!("accepting a player failed: {error}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

async fn player(shared: Arc<Shared>, mut stream: TcpStream, client: SocketAddr) -> Result<()> {
    stream.set_nodelay(true)?;
    let handshake: Handshake = tokio::time::timeout(handshake::TIMEOUT, handshake::read(&mut stream))
        .await
        .context("no handshake in time")??;
    let route = match shared.route(&handshake.host).await {
        Ok(route) => route,
        Err(error) => {
            warn!(host = %handshake.host, "looking up the route failed: {error:#}");
            None
        }
    };
    let Some(route) = route else {
        return refuse(stream, &handshake, "This address does not lead to a Minekube network.").await;
    };
    let mut candidates: Vec<_> = route.instances.iter().filter(|instance| instance.takes_players()).collect();
    candidates.sort_by_key(|instance| std::cmp::Reverse(instance.free()));
    let preamble = Preamble {
        client,
        host: handshake.host.clone(),
        network: route.network.to_string(),
        handshake: handshake.raw.clone(),
    };
    for instance in candidates {
        let Ok(addr) = instance.endpoint_addr() else { continue };
        match tokio::time::timeout(OPEN_TIMEOUT, shared.pool.open(&addr, &preamble)).await {
            Ok(Ok((send, recv))) => {
                debug!(%client, host = %handshake.host, instance = %*instance.id, "stream open");
                shared.streams.fetch_add(1, Ordering::Relaxed);
                let mut remote = tokio::io::join(recv, send);
                let copied = tokio::io::copy_bidirectional(&mut stream, &mut remote).await;
                shared.streams.fetch_sub(1, Ordering::Relaxed);
                copied?;
                return Ok(());
            }
            Ok(Err(error)) => warn!(instance = %*instance.id, "opening a stream failed: {error:#}"),
            Err(_) => warn!(instance = %*instance.id, "opening a stream took longer than {OPEN_TIMEOUT:?}"),
        }
    }
    // The route may name an instance that is gone: the next player asks the registry again.
    shared.routes.entries.lock().expect("routes lock").remove(&handshake.host);
    refuse(
        stream,
        &handshake,
        &format!("No server of {} is reachable right now. Try again in a moment.", *route.network),
    )
    .await
}

/// Answers without an instance: "offline" in the server list, a disconnect message for a join. A player
/// gets as long for it as for the handshake, so a silent one holds nothing for good.
async fn refuse(mut stream: TcpStream, handshake: &Handshake, message: &str) -> Result<()> {
    let answer = async {
        match handshake.intent {
            Intent::Status => reply::answer_status(&mut stream, reply::offline_status(handshake.protocol, message)).await,
            _ => {
                stream.write_all(&reply::login_disconnect(message)).await?;
                stream.shutdown().await
            }
        }
    };
    tokio::time::timeout(handshake::TIMEOUT, answer).await.context("no status request in time")??;
    Ok(())
}
