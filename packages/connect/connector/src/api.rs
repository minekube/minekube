//! Asking the API (`apps/platform/api`) over HTTP. Instances sign each request with their key;
//! relays show a short-lived token of an issuer the API trusts for relays. The types come from `connect_wire::registry`.

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use connect_wire::registry::{Instance, JoinRequest, NetworkName, Peers, RelayInfo, Route};
use iroh::SecretKey;
use reqwest::{RequestBuilder, StatusCode, Url};
use serde::de::DeserializeOwned;

use crate::directory::{BoxFuture, Directory};

/// The headers an instance proves its key with (see `proofHeaders` in `packages/platform/network/src/Registry.ts`).
pub const ID_HEADER: &str = "x-minekube-instance";
pub const AT_HEADER: &str = "x-minekube-at";
pub const SIGNATURE_HEADER: &str = "x-minekube-signature";

/// TLS for the API, over HTTP and the control channel alike: rustls with the ring provider iroh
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

/// How long the API may take to accept a connection, and then each read of its answer. Players wait on
/// some of its answers (a route, the peers of a new connection, a backend for a proxy): one that never comes
/// fails with this, and the caller's warning names it, instead of holding the player for good.
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// How long a whole request to the API may take, answer included: one that trickles its answer a byte at a
/// time, each within [`TIMEOUT`], fails with this instead.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// How long downloading a bundle may take, which can be megabytes over a slow link. No player waits on it.
const BUNDLE_TIMEOUT: Duration = Duration::from_secs(300);

/// The HTTP client for the API. It follows no redirect, which would carry the key's proof headers to wherever the
/// answer points: reqwest drops only its own sensitive headers on the way.
pub fn http() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .tls_backend_preconfigured(Arc::unwrap_or_clone(tls()))
                .connect_timeout(TIMEOUT)
                .read_timeout(TIMEOUT)
                .timeout(REQUEST_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("the API's HTTP client")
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

/// The API answered with a status other than success: its answer, unlike an error on the way to it.
#[derive(Debug)]
pub struct Refused {
    pub what: String,
    pub status: StatusCode,
    pub body: String,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the API refused {}: {} {}", self.what, self.status, self.body)
    }
}

impl std::error::Error for Refused {}

/// Whether `error` says nothing about the answer: the API was unreachable or slow, or failed itself (5xx,
/// 429). A refusal (401, 403, 404) is its answer, and no earlier answer stands in for it.
pub fn transient(error: &anyhow::Error) -> bool {
    !error.chain().any(|cause| {
        cause
            .downcast_ref::<Refused>()
            .is_some_and(|refused| !refused.status.is_server_error() && refused.status != StatusCode::TOO_MANY_REQUESTS)
    })
}

async fn read<T: DeserializeOwned>(request: RequestBuilder, what: &str) -> Result<Option<T>> {
    let response = request.send().await.with_context(|| format!("asking the API for {what}"))?;
    match response.status() {
        StatusCode::NOT_FOUND => Ok(None),
        status if status.is_success() => Ok(Some(response.json().await.with_context(|| format!("reading the API's {what}"))?)),
        status => Err(Refused {
            what: what.to_owned(),
            status,
            body: response.text().await.unwrap_or_default(),
        }
        .into()),
    }
}

fn url(base: &Url, path: &str, query: &[(&str, &str)]) -> Result<Url> {
    let mut url = base.join(path).with_context(|| format!("API URL {base}"))?;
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
    let response = request.send().await.context("asking the API to join")?;
    if !response.status().is_success() {
        bail!("{} {}", response.status(), response.text().await.unwrap_or_default());
    }
    Ok(())
}

/// The API as an instance sees it: the instances of its own network.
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
        let response = request.send().await.context("asking the API for a bundle")?;
        if !response.status().is_success() {
            bail!(
                "the API refused bundle {digest}: {} {}",
                response.status(),
                response.text().await.unwrap_or_default()
            );
        }
        Ok(response.bytes().await.context("reading a bundle")?.to_vec())
    }
}

impl Directory for InstanceClient {
    fn route<'a>(&'a self, _host: &'a str, _wake: bool) -> BoxFuture<'a, Result<Option<Route>>> {
        Box::pin(async { bail!("only relays route hosts") })
    }

    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>> {
        Box::pin(async move { self.get("v1/select", &[("selector", selector)]).await })
    }

    fn peers(&self) -> BoxFuture<'_, Result<Peers>> {
        Box::pin(self.get("v1/peers", &[]))
    }
}

/// The most a bundle's request to the API may carry: a spec with its input (at most 64 KiB, checked by the API).
pub const MAX_PROXIED_BODY: usize = 256 * 1024;

/// The most of the API's answer a bundle gets: a list of many instances.
pub const MAX_PROXIED_ANSWER: usize = 8 * 1024 * 1024;

/// How long a bundle's request may take: a long-poll waits up to 25 s for a change.
const PROXIED_TIMEOUT: Duration = Duration::from_secs(35);

/// The HTTP client for bundles' requests: a long-poll is silent for up to 25 s, so reads wait longer than [`http`]'s.
/// It follows no redirect, which would carry the key's headers to wherever the answer points.
fn proxy_http() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .tls_backend_preconfigured(Arc::unwrap_or_clone(tls()))
                .connect_timeout(TIMEOUT)
                .read_timeout(PROXIED_TIMEOUT)
                .timeout(PROXIED_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("the HTTP client for bundles' requests")
        })
        .clone()
}

/// A request of a bundle, checked by [`proxied`]: rebuilt by the connector from the parts it allows, so nothing the
/// bundle wrote reaches the API but those parts.
#[derive(Debug, Clone, PartialEq)]
pub struct Proxied {
    pub method: reqwest::Method,
    pub url: Url,
    pub body: Option<Vec<u8>>,
    /// A long-poll: it names `wait`, so the API may hold it for up to 25 s.
    pub long_poll: bool,
}

/// The API's answer to a bundle's request: its status, its `Retry-After` in seconds if it named one, and its body.
#[derive(Debug, PartialEq, Eq)]
pub struct Answer {
    pub status: u16,
    pub retry_after: Option<u32>,
    pub body: Vec<u8>,
}

/// The longest a long-poll of a bundle may wait, as the API takes `wait`.
const MAX_WAIT: u32 = 25;

impl Proxied {
    /// Signs the request with `key` now and sends it: the answer's status, `Retry-After` and body, at most
    /// [`MAX_PROXIED_ANSWER`]. Only the API's origin ever sees the key's headers: the URL is under it, and no redirect
    /// is followed.
    pub async fn send(self, key: &SecretKey) -> Result<Answer> {
        let mut request = proxy_http().request(self.method, self.url).header("accept", "application/json");
        if let Some(body) = self.body {
            request = request.header("content-type", "application/json").body(body);
        }
        for (name, value) in proof(key) {
            request = request.header(name, value);
        }
        let mut response = request.send().await.context("asking the API")?;
        let status = response.status().as_u16();
        // Only delta-seconds: the API never sends a date.
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u32>().ok());
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.context("reading the API's answer")? {
            if body.len() + chunk.len() > MAX_PROXIED_ANSWER {
                bail!("the API's answer is over {MAX_PROXIED_ANSWER} bytes");
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Answer { status, retry_after, body })
    }
}

/// A managed instance's name (a DNS label, at most 63 characters) or a joined one's id (64 hex digits), as
/// `InstanceRef` in `packages/platform/network/src/Instances.ts`.
fn instance_ref(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    let hex = bytes.len() == 64 && bytes.iter().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    let label = (1..=63).contains(&bytes.len())
        && bytes.iter().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        && bytes.first() != Some(&b'-')
        && bytes.last() != Some(&b'-');
    hex || label
}

/// Checks a request a bundle asks the connector to sign, and rebuilds it under `base`, the API's URL. A bundle may
/// ask only for the instances of its own `network`, exactly as `InstancesApi` serves them:
///
/// - `GET /v1/networks/<network>/instances`, with `selector`, `after` and `wait`;
/// - `GET /v1/networks/<network>/instances/<ref>`, with `after` and `wait`;
/// - `PUT` and `PATCH` there, with a JSON body;
/// - `DELETE` there, with `ifGeneration`.
///
/// `target` is a path with its query, never a URL: the origin is always the API's. Every segment is compared as
/// written, so a dot segment, a percent-encoded slash or anything else that a server could read as another path is
/// refused, and so is a query key the endpoint does not take, or one given twice. The query is rebuilt from what
/// it decodes to.
pub fn proxied(base: &Url, network: &str, method: &str, target: &str, body: Option<&[u8]>) -> Result<Proxied> {
    let refuse = |why: &str| anyhow::anyhow!("a bundle may not ask the API for {method} {target}: {why}");
    if network.parse::<NetworkName>().is_err() {
        return Err(refuse("this instance's network has no valid name"));
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if target.contains('#') {
        return Err(refuse("a fragment is no part of a request"));
    }
    let instance = match path.strip_prefix("/v1/networks/").and_then(|rest| rest.split_once('/')) {
        Some((named, rest)) if named == network => match rest.split_once('/') {
            None if rest == "instances" => None,
            Some(("instances", reference)) if instance_ref(reference) => Some(reference),
            _ => {
                return Err(refuse(
                    "only /v1/networks/<its network>/instances and /instances/<name or id> are open to bundles",
                ));
            }
        },
        Some(_) => return Err(refuse("only its own network's instances are open to a bundle")),
        None => {
            return Err(refuse(
                "only /v1/networks/<its network>/instances and /instances/<name or id> are open to bundles",
            ));
        }
    };
    let (method, keys, with_body): (reqwest::Method, &[&str], bool) = match (method, instance) {
        ("GET", None) => (reqwest::Method::GET, &["selector", "after", "wait"], false),
        ("GET", Some(_)) => (reqwest::Method::GET, &["after", "wait"], false),
        ("PUT", Some(_)) => (reqwest::Method::PUT, &[], true),
        ("PATCH", Some(_)) => (reqwest::Method::PATCH, &[], true),
        ("DELETE", Some(_)) => (reqwest::Method::DELETE, &["ifGeneration"], false),
        _ => return Err(refuse("not a method of that path")),
    };
    // The query as a server decodes it, through the same parser as any URL's.
    let decoded: Vec<(String, String)> = Url::parse(&format!("http://query.invalid/?{query}"))
        .map_err(|_| refuse("its query does not parse"))?
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    for (index, (key, value)) in decoded.iter().enumerate() {
        if !keys.contains(&key.as_str()) {
            return Err(refuse(&format!("the query key {key:?} is not one this path takes")));
        }
        if decoded[..index].iter().any(|(earlier, _)| earlier == key) {
            return Err(refuse(&format!("the query key {key} is given twice")));
        }
        let number = key != "selector";
        if number && (value.is_empty() || value.len() > 15 || !value.bytes().all(|byte| byte.is_ascii_digit())) {
            return Err(refuse(&format!("{key} is a whole number")));
        }
        if value.len() > 4096 {
            return Err(refuse(&format!("{key} is over 4096 bytes")));
        }
        if key == "wait" && value.parse::<u32>().map_or(true, |seconds| seconds > MAX_WAIT) {
            return Err(refuse(&format!("wait is at most {MAX_WAIT} seconds")));
        }
    }
    let long_poll = decoded.iter().any(|(key, _)| key == "wait");
    let body = match (with_body, body) {
        (true, Some(body)) if body.len() > MAX_PROXIED_BODY => return Err(refuse(&format!("its body is over {MAX_PROXIED_BODY} bytes"))),
        (true, Some(body)) if serde_json::from_slice::<serde::de::IgnoredAny>(body).is_err() => return Err(refuse("its body is not JSON")),
        (true, Some(body)) => Some(body.to_vec()),
        (true, None) => return Err(refuse("it needs a JSON body")),
        (false, Some(_)) => return Err(refuse("it takes no body")),
        (false, None) => None,
    };
    let path = match instance {
        None => format!("v1/networks/{network}/instances"),
        Some(reference) => format!("v1/networks/{network}/instances/{reference}"),
    };
    let mut url = base.join(&path).with_context(|| format!("API URL {base}"))?;
    url.set_query(None);
    if !decoded.is_empty() {
        url.query_pairs_mut().extend_pairs(&decoded);
    }
    // The network name comes from the API, but nothing that is not the API's own origin ever gets the key's headers.
    if url.origin() != base.origin() {
        bail!("the request for {target} left the API's origin");
    }
    Ok(Proxied { method, url, body, long_poll })
}

/// The API as a relay sees it: routes for every network, with a relay token.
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

    /// Tells the API this relay exists, so instances accept its streams.
    pub async fn announce(&self, relay: &RelayInfo) -> Result<()> {
        let request = self.http.post(url(&self.base, "v1/relays", &[])?).bearer_auth(self.token().await?).json(relay);
        let response = request.send().await.context("announcing the relay")?;
        if !response.status().is_success() {
            bail!("the API refused the relay: {} {}", response.status(), response.text().await.unwrap_or_default());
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
    fn route<'a>(&'a self, host: &'a str, wake: bool) -> BoxFuture<'a, Result<Option<Route>>> {
        Box::pin(async move {
            let mut query = vec![("host", host)];
            if let Some(network) = &self.default_network {
                query.push(("default", network));
            }
            if wake {
                query.push(("wake", "true"));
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

    use iroh::SecretKey;
    use reqwest::{Method, Url};
    use tokio::{io::AsyncReadExt, net::TcpListener};

    use super::{Proxied, proxied};

    const ID: &str = "a1e02b6787529ba7423955291e3e8385450d2900e923d565e100be5f8e1ea7d7";

    fn api() -> Url {
        "https://api.example/".parse().unwrap()
    }

    fn ask(method: &str, target: &str, body: Option<&str>) -> anyhow::Result<Proxied> {
        proxied(&api(), "dev", method, target, body.map(str::as_bytes))
    }

    fn allowed(method: &str, target: &str, body: Option<&str>) -> String {
        let request = ask(method, target, body).unwrap_or_else(|error| panic!("{method} {target}: {error:#}"));
        assert_eq!(request.method.as_str(), method);
        assert_eq!(request.body.as_deref(), body.map(str::as_bytes));
        request.url.to_string()
    }

    fn refused(method: &str, target: &str, body: Option<&str>) {
        if let Ok(request) = ask(method, target, body) {
            panic!("{method} {target:?} was let through as {} {}", request.method, request.url)
        }
    }

    #[test]
    fn lets_a_bundle_ask_for_its_own_networks_instances() {
        assert_eq!(
            allowed("GET", "/v1/networks/dev/instances", None),
            "https://api.example/v1/networks/dev/instances"
        );
        assert_eq!(
            allowed("GET", "/v1/networks/dev/instances?selector=game%3Dbedwars%2Cstage+in+%28a%2Cb%29", None),
            "https://api.example/v1/networks/dev/instances?selector=game%3Dbedwars%2Cstage+in+%28a%2Cb%29"
        );
        assert_eq!(
            allowed("GET", "/v1/networks/dev/instances/round-7?after=12&wait=25", None),
            "https://api.example/v1/networks/dev/instances/round-7?after=12&wait=25"
        );
        // The list long-polls too, as `watch({ selector })` asks for it.
        assert_eq!(
            allowed("GET", "/v1/networks/dev/instances?selector=game%3Dbedwars&after=12&wait=25", None),
            "https://api.example/v1/networks/dev/instances?selector=game%3Dbedwars&after=12&wait=25"
        );
        assert!(ask("GET", "/v1/networks/dev/instances?after=3&wait=0", None).unwrap().long_poll);
        assert!(!ask("GET", "/v1/networks/dev/instances?after=3", None).unwrap().long_poll);
        assert_eq!(
            allowed("GET", &format!("/v1/networks/dev/instances/{ID}"), None),
            format!("https://api.example/v1/networks/dev/instances/{ID}")
        );
        let spec = r#"{"spec":{"platform":"paper","version":"26.3","resources":{"memoryMiB":2048}}}"#;
        assert_eq!(
            allowed("PUT", "/v1/networks/dev/instances/round-7", Some(spec)),
            "https://api.example/v1/networks/dev/instances/round-7"
        );
        assert_eq!(
            allowed("PATCH", "/v1/networks/dev/instances/round-7", Some(r#"{"desired":"Stopped"}"#)),
            "https://api.example/v1/networks/dev/instances/round-7"
        );
        assert_eq!(
            allowed("DELETE", "/v1/networks/dev/instances/round-7?ifGeneration=3", None),
            "https://api.example/v1/networks/dev/instances/round-7?ifGeneration=3"
        );
        // Under an API with a path of its own, the request stays under it.
        let under = proxied(&"http://127.0.0.1:4776/api/".parse().unwrap(), "dev", "GET", "/v1/networks/dev/instances", None).unwrap();
        assert_eq!(under.url.as_str(), "http://127.0.0.1:4776/api/v1/networks/dev/instances");
    }

    #[test]
    fn refuses_paths_that_climb_out_or_hide_a_slash() {
        for target in [
            "/v1/networks/dev/instances/../../joins",
            "/v1/networks/dev/instances/..",
            "/v1/networks/dev/instances/.",
            "/v1/networks/dev/instances/./round-7",
            "/v1/networks/dev/../other/instances",
            "/v1/networks/dev/./instances",
            "/v1/networks/dev/instances/%2e%2e/%2e%2e/joins",
            "/v1/networks/dev/instances/%2E%2E",
            "/v1/networks/dev/instances%2F..%2F..%2Fjoins",
            "/v1/networks/dev/instances/round-7%2Fenrollments",
            "/v1/networks/dev/instances/round-7%2fenrollments",
            "/v1/networks/dev/instances/round-7%252Fenrollments",
            "/v1/networks/dev%2Fother/instances",
            "/v1/networks/dev/instances\\..\\..\\joins",
            "/v1/networks/dev/instances/round-7/",
            "/v1/networks/dev/instances/",
            "/v1/networks/dev/instances//round-7",
            "/v1//networks/dev/instances",
            "/v1/networks/dev/instances/round-7/enrollments",
            "/v1/networks/dev/instances/round-7;enrollments",
            "/v1/networks/dev/instances/round 7",
            "/v1/networks/dev/instances/round-7\r\nx-minekube-instance: other",
            "/v1/networks/dev/instances/-round",
            "/v1/networks/dev/instances/Round-7",
            "/v1/networks/dev/observations",
            "/v1/networks/dev/hosts/cloud",
            "/v1/networks/dev/host",
            "/v1/networks/dev",
            "/v1/joins",
            "/v1/peers",
            "/v1/connect",
            &format!("/v1/bundles/{}", "0".repeat(64)),
            "v1/networks/dev/instances",
            "",
        ] {
            refused("GET", target, None);
        }
        // One segment longer than a name and not an id.
        refused("GET", &format!("/v1/networks/dev/instances/{}", "z".repeat(64)), None);
        refused("GET", &format!("/v1/networks/dev/instances/{ID}0"), None);
    }

    #[test]
    fn refuses_another_network() {
        for target in [
            "/v1/networks/other/instances",
            "/v1/networks/dev2/instances",
            "/v1/networks/de/instances",
            "/v1/networks/DEV/instances",
            "/v1/networks/dev./instances",
            "/v1/networks/%64ev/instances",
            "/v1/networks/other/instances/round-7",
        ] {
            refused("GET", target, None);
        }
        // An instance whose network name could not be one is refused everything.
        assert!(proxied(&api(), "../other", "GET", "/v1/networks/../other/instances", None).is_err());
        assert!(proxied(&api(), "", "GET", "/v1/networks//instances", None).is_err());
    }

    #[test]
    fn refuses_another_origin() {
        for target in [
            "//evil.example/v1/networks/dev/instances",
            "///evil.example/v1/networks/dev/instances",
            "http://evil.example/v1/networks/dev/instances",
            "https://api.example/v1/networks/dev/instances",
            "https://api.example@evil.example/v1/networks/dev/instances",
            "@evil.example/v1/networks/dev/instances",
            "\\\\evil.example/v1/networks/dev/instances",
            "file:///etc/passwd",
            " /v1/networks/dev/instances",
        ] {
            refused("GET", target, None);
        }
    }

    #[test]
    fn refuses_query_tricks() {
        for target in [
            "/v1/networks/dev/instances?network=other",
            "/v1/networks/dev/instances?selector=a&selector=b",
            "/v1/networks/dev/instances?/../../v1/joins",
            "/v1/networks/dev/instances?selector=a#/../../joins",
            "/v1/networks/dev/instances#?selector=a",
            "/v1/networks/dev/instances/round-7?after=1&after=2",
            "/v1/networks/dev/instances/round-7?wait=25;after=1",
            "/v1/networks/dev/instances/round-7?wait=-1",
            "/v1/networks/dev/instances/round-7?wait=",
            "/v1/networks/dev/instances/round-7?wait=1e3",
            "/v1/networks/dev/instances/round-7?ifGeneration=1",
            "/v1/networks/dev/instances/round-7?selector=a",
            "/v1/networks/dev/instances/round-7?%77ait=1&wait=2",
            "/v1/networks/dev/instances/round-7?wait=26",
            "/v1/networks/dev/instances?wait=26",
            "/v1/networks/dev/instances?wait=99999999999",
            "/v1/networks/dev/instances?after=1&after=2",
            "/v1/networks/dev/instances?ifGeneration=1",
        ] {
            refused("GET", target, None);
        }
        refused("DELETE", "/v1/networks/dev/instances/round-7?ifGeneration=1&force=true", None);
        refused("PUT", "/v1/networks/dev/instances/round-7?network=other", Some("{}"));
        refused("PATCH", "/v1/networks/dev/instances/round-7?force=true", Some("{}"));
        // What a key or value decodes to is what goes on, encoded again: a path in a value stays a value.
        assert_eq!(
            allowed("GET", "/v1/networks/dev/instances?%73elector=a%2F..%2F..%2Fjoins", None),
            "https://api.example/v1/networks/dev/instances?selector=a%2F..%2F..%2Fjoins"
        );
        let long = format!("/v1/networks/dev/instances?selector={}", "a".repeat(4097));
        refused("GET", &long, None);
    }

    #[test]
    fn refuses_other_methods_and_bodies() {
        refused("POST", "/v1/networks/dev/instances/round-7/enrollments", Some(r#"{"generation":1}"#));
        refused("POST", "/v1/networks/dev/instances/round-7", Some("{}"));
        refused("POST", "/v1/networks/dev/instances", Some("{}"));
        refused("PUT", "/v1/networks/dev/instances", Some("{}"));
        refused("DELETE", "/v1/networks/dev/instances", None);
        refused("get", "/v1/networks/dev/instances", None);
        refused("GET ", "/v1/networks/dev/instances", None);
        refused("CONNECT", "/v1/networks/dev/instances", None);
        refused("GET", "/v1/networks/dev/instances", Some("{}"));
        refused("DELETE", "/v1/networks/dev/instances/round-7", Some("{}"));
        refused("PUT", "/v1/networks/dev/instances/round-7", None);
        refused("PATCH", "/v1/networks/dev/instances/round-7", Some("not json"));
        refused(
            "PUT",
            "/v1/networks/dev/instances/round-7",
            Some(&format!("[{}]", "0,".repeat(super::MAX_PROXIED_BODY / 2))),
        );
    }

    /// An API that answers the first request with `answer`, handing the request's head to the test.
    async fn one_answer(answer: String) -> (Url, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::AsyncWriteExt;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap()).parse().unwrap();
        let (heard, head) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).await.unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            let _ = heard.send(String::from_utf8_lossy(&request).into_owned());
            stream.write_all(answer.as_bytes()).await.unwrap();
        });
        (base, head)
    }

    #[tokio::test]
    async fn signs_what_it_sends_and_gives_back_the_answer() {
        let (base, head) = one_answer("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n[]".into()).await;
        let key = SecretKey::from_bytes(&[7; 32]);
        let request = proxied(&base, "dev", "GET", "/v1/networks/dev/instances?selector=game%3Dbedwars", None).unwrap();
        assert_eq!(request.method, Method::GET);
        let answer = request.send(&key).await.unwrap();
        assert_eq!((answer.status, answer.body.as_slice()), (200, b"[]".as_slice()));
        let head = head.await.unwrap().to_ascii_lowercase();
        assert!(
            head.starts_with("get /v1/networks/dev/instances?selector=game%3dbedwars http/1.1\r\n"),
            "{head}"
        );
        let header = |name: &str| {
            head.lines()
                .find_map(|line| line.strip_prefix(&format!("{name}: ")).map(str::to_owned))
                .unwrap_or_else(|| panic!("no {name} in {head}"))
        };
        // The proof verifies with the instance's key, as the API checks it.
        let id = header(super::ID_HEADER);
        assert_eq!(id, key.public().to_string());
        let signature: Vec<u8> = (0..128)
            .step_by(2)
            .map(|at| u8::from_str_radix(&header(super::SIGNATURE_HEADER)[at..at + 2], 16).unwrap())
            .collect();
        let signature = iroh::Signature::from_bytes(&signature.try_into().unwrap());
        let signed = format!("minekube-registry/v1 {id} {}", header(super::AT_HEADER));
        key.public().verify(signed.as_bytes(), &signature).unwrap();
    }

    #[tokio::test]
    async fn passes_on_how_long_to_wait_before_asking_again() {
        let too_many = "HTTP/1.1 429 Too Many Requests\r\nretry-after: 7\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}";
        let (base, _head) = one_answer(too_many.into()).await;
        let request = proxied(&base, "dev", "GET", "/v1/networks/dev/instances", None).unwrap();
        let answer = request.send(&SecretKey::from_bytes(&[7; 32])).await.unwrap();
        assert_eq!((answer.status, answer.retry_after), (429, Some(7)));
    }

    #[tokio::test]
    async fn the_connectors_own_requests_follow_no_redirect_either() {
        let elsewhere = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nlocation: http://{}/v1/peers\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            elsewhere.local_addr().unwrap()
        );
        let (base, _head) = one_answer(redirect).await;
        let client = super::InstanceClient::new(base, SecretKey::from_bytes(&[7; 32]));
        let error = crate::Directory::peers(&client).await.unwrap_err();
        assert!(format!("{error:#}").contains("307"), "{error:#}");
        let followed = tokio::time::timeout(Duration::from_millis(500), elsewhere.accept()).await;
        assert!(followed.is_err(), "the redirect was followed");
    }

    #[tokio::test]
    async fn follows_no_redirect_with_the_keys_headers() {
        let elsewhere = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nlocation: http://{}/v1/networks/dev/instances\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            elsewhere.local_addr().unwrap()
        );
        let (base, _head) = one_answer(redirect).await;
        let request = proxied(&base, "dev", "GET", "/v1/networks/dev/instances", None).unwrap();
        let answer = request.send(&SecretKey::from_bytes(&[7; 32])).await.unwrap();
        assert_eq!(answer.status, 307, "the bundle gets the redirect itself");
        let followed = tokio::time::timeout(Duration::from_millis(500), elsewhere.accept()).await;
        assert!(followed.is_err(), "the redirect was followed");
    }

    #[tokio::test]
    async fn speaks_tls_to_an_https_api() {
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
    async fn gives_up_on_an_api_that_never_answers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/route", listener.local_addr().unwrap());
        let asking = tokio::spawn(async move { super::http().get(url).send().await.map(|_| ()) });
        // Takes the request and says nothing, as an API that hangs.
        let (_stream, _) = listener.accept().await.unwrap();
        let failed = tokio::time::timeout(super::TIMEOUT + Duration::from_secs(2), asking).await;
        assert!(failed.expect("still waiting on the API").unwrap().is_err());
    }

    #[tokio::test]
    async fn gives_up_on_an_api_that_trickles_its_answer() {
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
        assert!(failed.expect("still waiting on the API").unwrap().is_err());
    }
}
