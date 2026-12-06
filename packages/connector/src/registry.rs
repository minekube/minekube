//! Asking the registry (`apps/registry`) over HTTP. Instances sign each request with their key;
//! relays show a short-lived token of an issuer the registry trusts for relays. The types come from `connect_wire::registry`.

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use connect_wire::registry::{Instance, JoinRequest, Peers, RelayInfo, Route};
use iroh::SecretKey;
use reqwest::{RequestBuilder, StatusCode, Url};
use serde::de::DeserializeOwned;

use crate::directory::{BoxFuture, Directory};

/// The headers an instance proves its key with (see `proofHeaders` in `packages/network/src/Registry.ts`).
pub const ID_HEADER: &str = "x-minekube-instance";
pub const AT_HEADER: &str = "x-minekube-at";
pub const SIGNATURE_HEADER: &str = "x-minekube-signature";

/// TLS for the registry, over HTTP and the control channel alike: rustls with the ring provider iroh
/// brings (no second one in the library) and the platform's certificate roots.
pub fn tls() -> Arc<rustls::ClientConfig> {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            use rustls_platform_verifier::BuilderVerifierExt;
            let config = rustls::ClientConfig::builder_with_provider(iroh::tls::default_provider())
                .with_safe_default_protocol_versions()
                .and_then(|builder| builder.with_platform_verifier())
                .expect("TLS with ring and the platform's roots")
                .with_no_client_auth();
            Arc::new(config)
        })
        .clone()
}

/// How long the registry may take to accept a connection, and then each read of its answer. Players wait on
/// some of its answers (a route, the peers of a new connection, a backend for a proxy): one that never comes
/// fails with this, and the caller's warning names it, instead of holding the player for good.
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// How long a whole request to the registry may take, answer included: one that trickles its answer a byte at a
/// time, each within [`TIMEOUT`], fails with this instead.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// How long downloading a bundle may take, which can be megabytes over a slow link. No player waits on it.
const BUNDLE_TIMEOUT: Duration = Duration::from_secs(300);

/// The HTTP client for the registry.
pub fn http() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .tls_backend_preconfigured(Arc::unwrap_or_clone(tls()))
                .connect_timeout(TIMEOUT)
                .read_timeout(TIMEOUT)
                .timeout(REQUEST_TIMEOUT)
                .build()
                .expect("the registry's HTTP client")
        })
        .clone()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The proof headers for a request now: the instance id, the time, and the key's signature of both.
pub fn proof(key: &SecretKey) -> [(&'static str, String); 3] {
    let id = key.public().to_string();
    let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    let signature = key.sign(format!("minekube-registry/v1 {id} {at}").as_bytes());
    [(ID_HEADER, id), (AT_HEADER, at.to_string()), (SIGNATURE_HEADER, hex(&signature.to_bytes()))]
}

/// The registry answered with a status other than success: its answer, unlike an error on the way to it.
#[derive(Debug)]
pub struct Refused {
    pub what: String,
    pub status: StatusCode,
    pub body: String,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the registry refused {}: {} {}", self.what, self.status, self.body)
    }
}

impl std::error::Error for Refused {}

/// Whether `error` says nothing about the answer: the registry was unreachable or slow, or failed itself (5xx,
/// 429). A refusal (401, 403, 404) is its answer, and no earlier answer stands in for it.
pub fn transient(error: &anyhow::Error) -> bool {
    !error.chain().any(|cause| {
        cause
            .downcast_ref::<Refused>()
            .is_some_and(|refused| !refused.status.is_server_error() && refused.status != StatusCode::TOO_MANY_REQUESTS)
    })
}

async fn read<T: DeserializeOwned>(request: RequestBuilder, what: &str) -> Result<Option<T>> {
    let response = request.send().await.with_context(|| format!("asking the registry for {what}"))?;
    match response.status() {
        StatusCode::NOT_FOUND => Ok(None),
        status if status.is_success() => Ok(Some(response.json().await.with_context(|| format!("reading the registry's {what}"))?)),
        status => Err(Refused {
            what: what.to_owned(),
            status,
            body: response.text().await.unwrap_or_default(),
        }
        .into()),
    }
}

fn url(base: &Url, path: &str, query: &[(&str, &str)]) -> Result<Url> {
    let mut url = base.join(path).with_context(|| format!("registry URL {base}"))?;
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    Ok(url)
}

/// Puts this instance's key into `network` with a token from its environment (`POST /v1/joins`). The
/// request is signed by the key, so the token alone lets no one else in.
pub async fn join(base: &Url, key: &SecretKey, network: &str, token: &str) -> Result<()> {
    let body = JoinRequest {
        network: network.parse().context("network name")?,
        token: token.to_owned(),
    };
    let mut request = http().post(url(base, "v1/joins", &[])?).json(&body);
    for (name, value) in proof(key) {
        request = request.header(name, value);
    }
    let response = request.send().await.context("asking the registry to join")?;
    if !response.status().is_success() {
        bail!("{} {}", response.status(), response.text().await.unwrap_or_default());
    }
    Ok(())
}

/// The registry as an instance sees it: the instances of its own network.
pub struct InstanceClient {
    base: Url,
    key: SecretKey,
    http: reqwest::Client,
}

impl InstanceClient {
    pub fn new(base: Url, key: SecretKey) -> Self {
        Self { base, key, http: http() }
    }

    async fn get<T: DeserializeOwned>(&self, path: &str, query: &[(&str, &str)]) -> Result<T> {
        let mut request = self.http.get(url(&self.base, path, query)?);
        for (name, value) in proof(&self.key) {
            request = request.header(name, value);
        }
        read(request, path).await?.ok_or_else(|| {
            Refused {
                what: path.to_owned(),
                status: StatusCode::NOT_FOUND,
                body: String::new(),
            }
            .into()
        })
    }

    /// A bundle of a revision assigned in this instance's network, by its digest (`GET /v1/bundles/:digest`).
    pub async fn bundle(&self, digest: &str) -> Result<Vec<u8>> {
        let mut request = self.http.get(url(&self.base, &format!("v1/bundles/{digest}"), &[])?).timeout(BUNDLE_TIMEOUT);
        for (name, value) in proof(&self.key) {
            request = request.header(name, value);
        }
        let response = request.send().await.context("asking the registry for a bundle")?;
        if !response.status().is_success() {
            bail!(
                "the registry refused bundle {digest}: {} {}",
                response.status(),
                response.text().await.unwrap_or_default()
            );
        }
        Ok(response.bytes().await.context("reading a bundle")?.to_vec())
    }
}

impl Directory for InstanceClient {
    fn route<'a>(&'a self, _host: &'a str) -> BoxFuture<'a, Result<Option<Route>>> {
        Box::pin(async { bail!("only relays route hosts") })
    }

    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>> {
        Box::pin(async move { self.get("v1/select", &[("selector", selector)]).await })
    }

    fn peers(&self) -> BoxFuture<'_, Result<Peers>> {
        Box::pin(self.get("v1/peers", &[]))
    }
}

/// The registry as a relay sees it: routes for every network, with a relay token.
pub struct RelayClient {
    base: Url,
    /// Holds the token, read before each request: the issuer renews it there (a Kubernetes projected
    /// service account token, or `mk` locally), so the relay never holds a lasting one.
    token: PathBuf,
    /// The network for hosts that name none (`localhost`, IPs), in development.
    default_network: Option<String>,
    http: reqwest::Client,
}

impl RelayClient {
    pub fn new(base: Url, token: PathBuf, default_network: Option<String>) -> Self {
        Self {
            base,
            token,
            default_network,
            http: http(),
        }
    }

    /// Tells the registry this relay exists, so instances accept its streams.
    pub async fn announce(&self, relay: &RelayInfo) -> Result<()> {
        let request = self.http.post(url(&self.base, "v1/relays", &[])?).bearer_auth(self.token().await?).json(relay);
        let response = request.send().await.context("announcing the relay")?;
        if !response.status().is_success() {
            bail!(
                "the registry refused the relay: {} {}",
                response.status(),
                response.text().await.unwrap_or_default()
            );
        }
        Ok(())
    }

    async fn token(&self) -> Result<String> {
        let token = tokio::fs::read_to_string(&self.token)
            .await
            .with_context(|| format!("reading the relay token {}", self.token.display()))?;
        Ok(token.trim().to_owned())
    }
}

impl Directory for RelayClient {
    fn route<'a>(&'a self, host: &'a str) -> BoxFuture<'a, Result<Option<Route>>> {
        Box::pin(async move {
            let mut query = vec![("host", host)];
            if let Some(network) = &self.default_network {
                query.push(("default", network));
            }
            read(self.http.get(url(&self.base, "v1/route", &query)?).bearer_auth(self.token().await?), "a route").await
        })
    }

    fn select<'a>(&'a self, _selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>> {
        Box::pin(async { bail!("relays do not select") })
    }

    fn peers(&self) -> BoxFuture<'_, Result<Peers>> {
        Box::pin(async { bail!("relays take no streams") })
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::{io::AsyncReadExt, net::TcpListener};

    #[tokio::test]
    async fn speaks_tls_to_an_https_registry() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("https://localhost:{}/v1/peers", listener.local_addr().unwrap().port());
        let asking = tokio::spawn(async move { super::http().get(url).send().await.map(|_| ()) });
        let (mut stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
        let mut hello = vec![0; 512];
        let read = stream.read(&mut hello).await.unwrap();
        assert_eq!(&hello[..2], &[0x16, 0x03], "not TLS: {:?}", &hello[..read]);
        assert_eq!(hello[5], 0x01, "not a ClientHello");
        drop(stream);
        assert!(asking.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn gives_up_on_a_registry_that_never_answers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/route", listener.local_addr().unwrap());
        let asking = tokio::spawn(async move { super::http().get(url).send().await.map(|_| ()) });
        // Takes the request and says nothing, as a registry that hangs.
        let (_stream, _) = listener.accept().await.unwrap();
        let failed = tokio::time::timeout(super::TIMEOUT + Duration::from_secs(2), asking).await;
        assert!(failed.expect("still waiting on the registry").unwrap().is_err());
    }

    #[tokio::test]
    async fn gives_up_on_a_registry_that_trickles_its_answer() {
        use tokio::io::AsyncWriteExt;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/route", listener.local_addr().unwrap());
        let asking = tokio::spawn(async move { super::read::<serde_json::Value>(super::http().get(url), "a route").await.map(|_| ()) });
        let (mut stream, _) = listener.accept().await.unwrap();
        // Answers, but a byte a second: each read is well within TIMEOUT, the whole never ends.
        let trickling = tokio::spawn(async move {
            let mut request = vec![0; 1024];
            let _ = stream.read(&mut request).await;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100000\r\n\r\n[")
                .await
                .unwrap();
            while stream.write_all(b" ").await.is_ok() {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        let failed = tokio::time::timeout(super::REQUEST_TIMEOUT + Duration::from_secs(2), asking).await;
        trickling.abort();
        assert!(failed.expect("still waiting on the registry").unwrap().is_err());
    }
}
