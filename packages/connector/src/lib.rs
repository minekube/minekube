//! The connector makes an endpoint (Velocity, Paper, any server side of the Minecraft protocol)
//! reachable without an open port. It runs in the endpoint's process, holds an iroh endpoint whose key
//! is the instance's identity, takes player streams from relays and other instances of its network, and
//! hands each to the platform as a session ([`Events`]). The platform writes back with
//! [`Connector::write`]. For a proxy, [`Connector::forward`] opens a loopback port that reaches the
//! instances a selector picks. [`Connector::token`] signs instance tokens with the instance's key, and
//! [`Connector::api_request`] signs a bundle's requests to its network's instances in the API ([`api::proxied`]).
//!
//! The JVM uses it through the C ABI in [`ffi`].

pub mod api;
pub mod bundles;
mod control;
pub mod dial;
pub mod directory;
pub mod ffi;
pub mod key;
mod sessions;
pub mod silence;
pub mod token;

use std::{
    collections::{BTreeMap, HashSet},
    path::PathBuf,
    str::FromStr,
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use connect_wire::{
    ALPN_PLAY,
    preamble::Preamble,
    registry::{BundleDigest, InstanceId},
};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl,
    endpoint::{QuicTransportConfig, presets},
};
use serde::Deserialize;
use tokio::net::TcpListener;
use tracing::{debug, info, warn};

pub use connect_wire;
pub use directory::{Directory, Instance, InstanceExt, Load, Route};

/// Player streams one peer (a relay, a proxy) may have open to this instance at once.
const MAX_PLAYERS_PER_PEER: u32 = 10_000;

/// How long the API's last answer (peers, a selection) stands in while it does not answer, as long as the
/// relay keeps a route it cannot renew. An API down for longer gets no players placed on stale answers.
const LAST_ANSWER_MAX_AGE: Duration = Duration::from_secs(600);

/// Whether the API's last answer, given `at`, stands in for a request that failed with `error`: only while
/// the failure says nothing about the answer ([`api::transient`]) and the answer is younger than
/// [`LAST_ANSWER_MAX_AGE`]. A refusal (this instance left its network) ends it at once.
fn stands_in(at: Option<Instant>, error: &anyhow::Error, now: Instant) -> bool {
    api::transient(error) && at.is_some_and(|at| now.saturating_duration_since(at) < LAST_ANSWER_MAX_AGE)
}

/// QUIC settings for every Minekube endpoint (connectors and relays). One stream per player on one
/// connection per peer: QUIC's default of 100 open streams is too few. A peer that went away without
/// closing (a crash) is noticed after 10 s of silence instead of 30 s, so players reach its restart
/// sooner; keep-alives every 2 s keep a healthy connection from looking silent, also across a network
/// change, which takes iroh a second or two.
pub fn transport() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        .max_concurrent_bidi_streams(MAX_PLAYERS_PER_PEER.into())
        .keep_alive_interval(std::time::Duration::from_secs(2))
        .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(10_000).into()))
        .build()
}

/// How the connector starts, given as JSON over the C ABI.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// The instance key file, made on first start; relative to the data directory.
    #[serde(default = "default_key")]
    pub key: PathBuf,
    /// The network this instance belongs to, with a `file` directory. The registry knows it otherwise.
    #[serde(default)]
    pub network: Option<String>,
    /// Joins a network with a token its environment gives it, where a trust rule of the network covers
    /// the token's issuer and subject (`mk trust`), instead of waiting to be claimed. Needs the API.
    #[serde(default)]
    pub join: Option<JoinConfig>,
    /// Relays to pick the home relay from (iroh measures and takes the nearest).
    pub relays: Vec<String>,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    pub directory: DirectoryConfig,
    /// The platform (`paper`, `velocity`) and its version, which the registry turns into labels. Set by the
    /// platform's side of the C ABI.
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub version: String,
    /// For a proxy: the names it knows its backends by, each with the label selector that picks the
    /// backend. Each gets a loopback port ([`Connector::servers`]).
    #[serde(default)]
    pub servers: BTreeMap<String, String>,
    /// Where the platform's runtime loads bundles from, relative to the data directory; the connector writes
    /// the bundles the network assigns this instance there (`mk deploy`), next to what `mk dev` installs. The C ABI
    /// sets it unless the config does: `games` on Paper, `bundles` elsewhere. Without it (the relay), none are written.
    #[serde(default)]
    pub bundles: Option<PathBuf>,
    /// The platform's load until it reports one ([`Connector::report`]), which `Hello` carries. The C ABI starts a
    /// platform as taking no players, so a server that still loads its worlds never says it does. Without (the relay),
    /// ready, with its sessions as players.
    #[serde(skip)]
    pub load: Option<Load>,
}

fn default_key() -> PathBuf {
    "instance.key".into()
}

impl Config {
    /// Makes the paths in the config relative to `directory` (the plugin's data folder).
    pub fn within(mut self, directory: &std::path::Path) -> Self {
        self.key = directory.join(&self.key);
        if let Some(join) = &mut self.join {
            join.token = directory.join(&join.token);
        }
        match &mut self.directory {
            DirectoryConfig::File(path) => *path = directory.join(&*path),
            DirectoryConfig::Api(_) => {}
        }
        self
    }
}

/// A federated join: the network, and the file the environment keeps a fresh token in (a Kubernetes
/// projected service account token, a CI job's OIDC token). Read again for every attempt, as it rotates.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinConfig {
    pub network: String,
    pub token: PathBuf,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DirectoryConfig {
    /// A [`directory::Recorded`] JSON file, for tests and offline development.
    File(PathBuf),
    /// The API's URL: the instance keeps a control channel to it and asks it.
    Api(String),
}

/// What the connector tells the platform. Called from the connector's threads; each call should do
/// the least it can and return.
pub trait Events: Send + Sync + 'static {
    /// A player stream arrived. Its bytes follow in [`Events::data`], the handshake first.
    fn session(&self, id: u64, preamble: &Preamble);
    /// Bytes from the player.
    fn data(&self, id: u64, bytes: &[u8]);
    /// The session's write queue drained after [`Connector::write`] reported it full.
    fn writable(&self, id: u64);
    /// The player side ended. Not called for sessions the platform closed itself.
    fn closed(&self, id: u64, reason: &str);
}

/// Who opened a connection to this instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Peer {
    /// A Minekube relay: its preambles carry the player's real address.
    Relay,
    /// An instance of the same network (a proxy reaching its backend): its preambles say nothing
    /// trustworthy about the player, so the client address is dropped.
    Instance,
}

#[derive(Default)]
struct KnownPeers {
    at: Option<Instant>,
    relays: HashSet<EndpointId>,
    instances: HashSet<EndpointId>,
}

impl KnownPeers {
    fn kind(&self, peer: &EndpointId) -> Option<Peer> {
        if self.relays.contains(peer) {
            Some(Peer::Relay)
        } else if self.instances.contains(peer) {
            Some(Peer::Instance)
        } else {
            None
        }
    }
}

fn ids(ids: &[InstanceId]) -> HashSet<EndpointId> {
    ids.iter().filter_map(|id| EndpointId::from_str(id).ok()).collect()
}

pub(crate) struct Shared {
    pub events: Arc<dyn Events>,
    pub sessions: sessions::Table,
    pub directory: directory::Shared,
    /// The network, from the config or the API's `Welcome`; `None` until claimed.
    pub network: RwLock<Option<String>>,
    /// The code to claim this instance with, while it belongs to no network.
    pub claim: Mutex<Option<String>>,
    /// The labels the registry gave the instance when it joined (`Welcome`), over its own.
    pub granted: RwLock<BTreeMap<String, String>>,
    /// What the platform last reported ([`Connector::report`]); its receivers hear only when its readiness changed.
    load: tokio::sync::watch::Sender<Option<Load>>,
    peers: Mutex<KnownPeers>,
    pub pool: dial::Pool,
    /// The last answer for each selector a forwarded port asks about, used while the API does not answer.
    selections: Mutex<std::collections::HashMap<String, (Instant, Vec<Instance>)>>,
    /// Warnings about the platform leaving players unanswered ([`silence`]).
    pub silences: silence::Limiter,
    /// Warnings players or a down API can cause, many times a second (a last answer used, a stream that did
    /// not open), per kind.
    warnings: silence::Limiter,
    /// The bundles the network last assigned this instance (`Bundles`), for [`bundles::run`].
    pub bundles: tokio::sync::watch::Sender<Option<Vec<connect_wire::registry::Bundle>>>,
    /// The digests of the bundles the runtime runs ([`Connector::running`]), sorted; `None` until it says.
    pub running: tokio::sync::watch::Sender<Option<Vec<BundleDigest>>>,
    /// Whether this is a managed instance and which, as far as the API said (`Self`, [`control::Management`]).
    pub managed: RwLock<control::Management>,
}

impl Shared {
    fn load(&self) -> Load {
        self.load.borrow().clone().unwrap_or_else(|| control::default_load(self.sessions.len()))
    }

    /// What `peer` is, if it may open player streams here: a relay or an instance of this network.
    async fn peer(&self, peer: EndpointId) -> Option<Peer> {
        let fresh = |at: Option<Instant>, max: Duration| at.is_some_and(|at| at.elapsed() < max);
        {
            let known = self.peers.lock().expect("peers lock");
            let kind = known.kind(&peer);
            if (kind.is_some() && fresh(known.at, Duration::from_secs(30))) || fresh(known.at, Duration::from_secs(1)) {
                return kind;
            }
        }
        match self.directory.peers().await {
            Ok(peers) => {
                let known = KnownPeers {
                    at: Some(Instant::now()),
                    relays: ids(&peers.relays),
                    instances: ids(&peers.instances),
                };
                let kind = known.kind(&peer);
                *self.peers.lock().expect("peers lock") = known;
                kind
            }
            Err(error) => {
                let now = Instant::now();
                let mut known = self.peers.lock().expect("peers lock");
                let stands_in = stands_in(known.at, &error, now);
                if let Some(held) = self.warnings.allow("peers", now) {
                    let held = silence::held_back(held);
                    if stands_in {
                        warn!("looking up allowed peers failed, using the last answer: {error:#}{held}");
                    } else {
                        warn!("looking up allowed peers failed, admitting none: {error:#}{held}");
                    }
                }
                if stands_in {
                    known.kind(&peer)
                } else {
                    *known = KnownPeers::default();
                    None
                }
            }
        }
    }
}

/// How many of the bundles' requests to the API may be in flight at once ([`Connector::api_request`]).
pub const MAX_PROXIED_IN_FLIGHT: usize = 16;

/// How many of those may be long-polls (`wait`), which the API holds for up to 25 s: the rest stay for other requests.
pub const MAX_PROXIED_LONG_POLLS: usize = 8;

/// A bundle's request to the API on its way ([`Connector::api_request`]): the API's answer. Dropping it ends the
/// request and frees its place.
pub type Asking = directory::BoxFuture<'static, Result<api::Answer>>;

/// A running connector.
pub struct Connector {
    shared: Arc<Shared>,
    endpoint: Endpoint,
    runtime: tokio::runtime::Handle,
    servers: Vec<(String, u16)>,
    /// The API's URL, which the network's issuer is under; none with a `file` directory.
    api: Option<reqwest::Url>,
    /// The instance's own labels, platform and version, which its tokens carry with the granted ones ([`token::labels`]).
    about: (BTreeMap<String, String>, String, String),
    /// What runs for the connector's lifetime (accepting, the control channel, forwarded ports), ended by [`Connector::stop`].
    tasks: Mutex<Vec<tokio::task::AbortHandle>>,
    /// Bundles' requests to the API in flight ([`Connector::api_request`]), at most [`MAX_PROXIED_IN_FLIGHT`].
    proxied: Arc<tokio::sync::Semaphore>,
    /// Those of them that are long-polls, at most [`MAX_PROXIED_LONG_POLLS`], shared by every bundle of the server.
    long_polls: Arc<tokio::sync::Semaphore>,
}

impl Connector {
    /// Starts the connector on the current Tokio runtime.
    pub async fn start(config: Config, events: Arc<dyn Events>) -> Result<Self> {
        Self::start_with(config, None, events).await
    }

    /// Starts the connector with `directory` in place of the one the config names, for tests.
    pub async fn start_with(config: Config, directory: Option<directory::Shared>, events: Arc<dyn Events>) -> Result<Self> {
        let key = key::load_or_create(&config.key)?;
        let relays = config
            .relays
            .iter()
            .map(|url| RelayUrl::from_str(url).with_context(|| format!("relay {url}")))
            .collect::<Result<Vec<_>>>()?;
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .alpns(vec![ALPN_PLAY.to_vec()])
            .transport_config(transport())
            .relay_mode(if relays.is_empty() { RelayMode::Disabled } else { RelayMode::custom(relays) })
            .bind()
            .await
            .context("binding the iroh endpoint")?;
        info!(id = %endpoint.id(), "connector started");
        // With the API, the instance keeps a control channel to it and learns its network there.
        let api_url = match (&directory, &config.directory) {
            (None, DirectoryConfig::Api(url)) => Some(reqwest::Url::parse(url).with_context(|| format!("API {url}"))?),
            _ => None,
        };
        let directory: directory::Shared = match (directory, &api_url, &config.directory) {
            (_, Some(url), _) => Arc::new(api::InstanceClient::new(url.clone(), endpoint.secret_key().clone())),
            (Some(directory), None, _) => directory,
            (None, None, DirectoryConfig::File(path)) => Arc::new(directory::File(path.clone())),
            (None, None, DirectoryConfig::Api(_)) => unreachable!("an API URL is parsed above"),
        };
        if api_url.is_none() {
            config.network.as_ref().context("without the API, the config names the network")?;
            if config.join.is_some() {
                anyhow::bail!("joining with a token needs the API");
            }
        }
        let shared = Arc::new(Shared {
            events,
            sessions: Default::default(),
            directory,
            network: RwLock::new(config.network.clone()),
            claim: Mutex::default(),
            granted: RwLock::default(),
            load: tokio::sync::watch::Sender::new(config.load.clone()),
            peers: Mutex::default(),
            pool: dial::Pool::new(endpoint.clone()),
            selections: Mutex::default(),
            silences: silence::Limiter::default(),
            warnings: silence::Limiter::default(),
            bundles: tokio::sync::watch::Sender::new(None),
            running: tokio::sync::watch::Sender::new(None),
            managed: RwLock::default(),
        });
        let mut tasks = vec![tokio::spawn(sessions::accept(endpoint.clone(), shared.clone())).abort_handle()];
        if let Some(url) = &api_url {
            let about = control::About {
                labels: config.labels.clone().into_iter().collect::<std::collections::HashMap<_, _>>().into(),
                platform: config.platform.clone(),
                version: config.version.clone(),
            };
            let control = control::run(
                url.clone(),
                endpoint.secret_key().clone(),
                endpoint.clone(),
                shared.clone(),
                about,
                config.join.clone(),
            );
            tasks.push(tokio::spawn(control).abort_handle());
            if let Some(directory) = &config.bundles {
                let api = api::InstanceClient::new(url.clone(), endpoint.secret_key().clone());
                let installing = bundles::run(api, directory.clone(), config.version.clone(), shared.bundles.subscribe());
                tasks.push(tokio::spawn(installing).abort_handle());
            }
        }
        let mut connector = Self {
            shared,
            endpoint,
            runtime: tokio::runtime::Handle::current(),
            servers: Vec::new(),
            api: api_url,
            about: (config.labels.clone(), config.platform.clone(), config.version.clone()),
            tasks: Mutex::new(tasks),
            proxied: Arc::new(tokio::sync::Semaphore::new(MAX_PROXIED_IN_FLIGHT)),
            long_polls: Arc::new(tokio::sync::Semaphore::new(MAX_PROXIED_LONG_POLLS)),
        };
        for (name, selector) in &config.servers {
            let port = connector.forward(selector)?;
            connector.servers.push((name.clone(), port));
        }
        Ok(connector)
    }

    /// The loopback port of each configured server name.
    pub fn servers(&self) -> &[(String, u16)] {
        &self.servers
    }

    pub fn id(&self) -> EndpointId {
        self.endpoint.id()
    }

    /// How to reach this instance right now: its home relay and direct addresses.
    pub fn addr(&self) -> EndpointAddr {
        self.endpoint.addr()
    }

    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    /// Waits until the connector has a home relay.
    pub async fn online(&self) {
        self.endpoint.online().await
    }

    /// Queues bytes for the player. `false` means the queue is over its limit: stop reading from the
    /// platform until [`Events::writable`]. The bytes are taken either way.
    pub fn write(&self, id: u64, bytes: &[u8]) -> bool {
        self.shared.sessions.write(id, bytes)
    }

    /// Stops or resumes reading from the player, for backpressure toward the platform.
    pub fn pause(&self, id: u64, paused: bool) {
        self.shared.sessions.pause(id, paused)
    }

    /// Ends a session from the platform's side, after what is queued has been sent.
    pub fn close(&self, id: u64) {
        self.shared.sessions.close(id)
    }

    pub fn sessions(&self) -> usize {
        self.shared.sessions.len()
    }

    /// The network this instance is in, once known.
    pub fn network(&self) -> Option<String> {
        self.shared.network.read().expect("network lock").clone()
    }

    /// The code to claim this instance with (`mk claim`), while it belongs to no network.
    pub fn claim_code(&self) -> Option<String> {
        self.shared.claim.lock().expect("claim lock").clone()
    }

    /// The network the bundles' tokens and API requests are for: the one this instance is in now, read again on
    /// each call since a rejoin changes it. `None` while it belongs to no network, or without an API, where no issuer
    /// lists its key and no API answers for it.
    pub fn bundle_network(&self) -> Option<String> {
        self.api.as_ref().and(self.network())
    }

    /// A short-lived token for `audience`, signed with the instance's key and issued by its network
    /// ([`token`]). `None` while the instance belongs to no network, or without an API, where no
    /// issuer lists its key.
    pub fn token(&self, audience: &str) -> Result<Option<String>> {
        let (Some(api), Some(network)) = (&self.api, self.bundle_network()) else {
            return Ok(None);
        };
        if token::names_api(api, audience) {
            anyhow::bail!("no token for the API itself or for minekube, the audience trust rules take: name the service that checks it");
        }
        let issuer = token::issuer(api, &network);
        let (own, platform, version) = &self.about;
        let labels = token::labels(own, &self.shared.granted.read().expect("granted lock"), platform, version);
        token::sign(self.endpoint.secret_key(), &issuer, audience, labels, std::time::SystemTime::now()).map(Some)
    }

    /// The platform's own count of players and slots, reported to the API from now on: at once when it now takes
    /// players or no longer does (a server that started while it loaded its worlds), else with the next report.
    pub fn report(&self, load: Load) {
        self.shared.load.send_if_modified(|current| {
            let was = current.as_ref().map_or(control::default_load(0).ready, |current| current.ready);
            let changed = was != load.ready;
            *current = Some(load);
            changed
        });
    }

    /// The digests of the bundles the runtime runs now (the SHA-256 of each file, hex), reported to the API at once
    /// when they changed and with every report after. Fails, changing nothing, on one that is no digest.
    pub fn running<'a>(&self, digests: impl IntoIterator<Item = &'a str>) -> Result<()> {
        let mut digests = digests
            .into_iter()
            .map(|digest| digest.parse::<BundleDigest>().map_err(|_| anyhow::anyhow!("not a bundle digest: {digest:?}")))
            .collect::<Result<Vec<_>>>()?;
        digests.sort_by(|a, b| a.as_str().cmp(b.as_str()));
        digests.dedup();
        self.shared.running.send_if_modified(|running| {
            let changed = running.as_ref() != Some(&digests);
            if changed {
                let revisions: Vec<&str> = digests.iter().map(|digest| &digest.as_str()[..12]).collect();
                if revisions.is_empty() {
                    info!("the runtime runs no bundles");
                } else {
                    info!("the runtime runs bundles {}", revisions.join(" "));
                }
                *running = Some(digests);
            }
            changed
        });
        Ok(())
    }

    /// Whether this is a managed instance and which, as JSON tagged by `_tag`: `Managed` with `name`, `generation`,
    /// `definition` and `input`, `NotManaged`, or `Unknown` until the API said. Without an API, never managed.
    pub fn instance(&self) -> String {
        let managed = match self.api {
            None => control::Management::NotManaged,
            Some(_) => self.shared.managed.read().expect("managed lock").clone(),
        };
        serde_json::to_string(&managed).expect("an instance as JSON")
    }

    /// A request a bundle asks for, checked against what a bundle may ask ([`api::proxied`]): sending it signs it with
    /// the instance's key, which stays here, and gives the API's status and body. `None` while the instance belongs to
    /// no network, or without an API. A refusal says why, and sends nothing.
    pub fn api_request(&self, method: &str, target: &str, body: Option<&[u8]>) -> Result<Option<Asking>> {
        let (Some(api), Some(network)) = (&self.api, self.bundle_network()) else {
            return Ok(None);
        };
        let request = api::proxied(api, &network, method, target, body)?;
        // Each request may hold an answer of up to MAX_PROXIED_ANSWER for as long as a long-poll: a bundle that asks in a
        // loop gets refused instead of holding the connector's memory.
        let permit = self
            .proxied
            .clone()
            .try_acquire_owned()
            .map_err(|_| anyhow::anyhow!("too many requests in flight: at most {MAX_PROXIED_IN_FLIGHT} at once"))?;
        let long_poll = match request.long_poll {
            true => Some(
                self.long_polls
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| anyhow::anyhow!("too many long-polls in flight: at most {MAX_PROXIED_LONG_POLLS} at once"))?,
            ),
            false => None,
        };
        let key = self.endpoint.secret_key().clone();
        Ok(Some(Box::pin(async move {
            let answer = request.send(&key).await;
            drop((permit, long_poll));
            answer
        })))
    }

    /// Opens a loopback port; each connection to it becomes a stream to an instance `selector` picks.
    pub fn forward(&self, selector: &str) -> Result<u16> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").context("binding a loopback port")?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let listener = {
            let _entered = self.runtime.enter();
            TcpListener::from_std(listener)?
        };
        let shared = self.shared.clone();
        let selector = selector.to_string();
        info!(%selector, port, "forwarding");
        let task = self.runtime.spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, peer)) => {
                        let shared = shared.clone();
                        let selector = selector.clone();
                        tokio::spawn(async move {
                            if let Err(error) = forward(&shared, &selector, stream, peer).await
                                && let Some(held) = shared.warnings.allow(&format!("forward {selector}"), Instant::now())
                            {
                                warn!(%selector, "forwarding failed: {error:#}{}", silence::held_back(held));
                            }
                        });
                    }
                    Err(error) => warn!("accepting on the {selector} port failed: {error}"),
                }
            }
        });
        self.tasks.lock().expect("tasks lock").push(task.abort_handle());
        Ok(port)
    }

    /// Tells the endpoint its network changed (a new address, an interface up or down).
    pub async fn network_change(&self) {
        self.endpoint.network_change().await
    }

    /// Stops taking players and leaves the API: the instance goes offline at once.
    pub async fn stop(&self) {
        for task in self.tasks.lock().expect("tasks lock").drain(..) {
            task.abort();
        }
        self.endpoint.close().await
    }
}

impl Shared {
    /// The instances `selector` picks: the API's answer, or while it does not answer, the last one it gave,
    /// for as long as [`stands_in`] allows.
    async fn select(&self, selector: &str) -> Result<Vec<Instance>> {
        match self.directory.select(selector).await {
            Ok(instances) => {
                let mut selections = self.selections.lock().expect("selections lock");
                selections.insert(selector.to_owned(), (Instant::now(), instances.clone()));
                Ok(instances)
            }
            Err(error) => {
                let now = Instant::now();
                let mut selections = self.selections.lock().expect("selections lock");
                let last = selections.get(selector).filter(|(at, _)| stands_in(Some(*at), &error, now));
                let Some((_, last)) = last else {
                    selections.remove(selector);
                    return Err(error);
                };
                if let Some(held) = self.warnings.allow(&format!("select {selector}"), now) {
                    warn!(%selector, "selecting instances failed, using the last answer: {error:#}{}", silence::held_back(held));
                }
                Ok(last.clone())
            }
        }
    }
}

/// Passes one connection to a forwarded port to an instance `selector` picks: the one with the most free slots
/// that opens a stream within [`dial::OPEN_TIMEOUT`], the next one otherwise, as the relay does for players.
async fn forward(shared: &Shared, selector: &str, mut stream: tokio::net::TcpStream, peer: std::net::SocketAddr) -> Result<()> {
    let instances = shared.select(selector).await?;
    let candidates = directory::candidates(&instances);
    if candidates.is_empty() {
        anyhow::bail!("no instance matches {selector}");
    }
    let network = shared
        .network
        .read()
        .expect("network lock")
        .clone()
        .context("this instance belongs to no network yet")?;
    let preamble = Preamble {
        client: peer,
        host: String::new(),
        network,
        handshake: Default::default(),
    };
    for instance in candidates {
        let Ok(addr) = instance.endpoint_addr() else { continue };
        match tokio::time::timeout(dial::OPEN_TIMEOUT, shared.pool.open(&addr, &preamble)).await {
            Ok(Ok((send, recv))) => {
                debug!(%selector, instance = %*instance.id, "forwarded stream open");
                let mut remote = tokio::io::join(recv, send);
                stream.set_nodelay(true)?;
                tokio::io::copy_bidirectional(&mut stream, &mut remote).await?;
                return Ok(());
            }
            Ok(Err(error)) => {
                if let Some(held) = shared.warnings.allow(&format!("open {}", *instance.id), Instant::now()) {
                    warn!(%selector, instance = %*instance.id, "opening a stream failed: {error:#}{}", silence::held_back(held));
                }
            }
            Err(_) => {
                if let Some(held) = shared.warnings.allow(&format!("open {}", *instance.id), Instant::now()) {
                    warn!(%selector, instance = %*instance.id, "opening a stream took longer than {:?}{}", dial::OPEN_TIMEOUT, silence::held_back(held));
                }
            }
        }
    }
    anyhow::bail!("no instance {selector} picks opened a stream")
}

#[cfg(test)]
mod tests {
    use reqwest::StatusCode;

    use super::*;

    fn refused(status: u16) -> anyhow::Error {
        anyhow::Error::from(api::Refused {
            what: "v1/select".into(),
            status: StatusCode::from_u16(status).unwrap(),
            body: String::new(),
        })
        .context("selecting")
    }

    #[test]
    fn a_last_answer_stands_in_only_for_an_api_that_says_nothing_and_only_for_so_long() {
        let now = Instant::now();
        let recent = Some(now - Duration::from_secs(5));
        // No answer, a slow one, a failing API: the last answer stands in.
        assert!(stands_in(recent, &anyhow::anyhow!("connection refused"), now));
        assert!(stands_in(recent, &refused(503), now));
        assert!(stands_in(recent, &refused(429), now));
        // A refusal is the API's answer: this instance left its network, or the selector is unknown.
        for status in [401, 403, 404] {
            assert!(!stands_in(recent, &refused(status), now), "{status}");
        }
        // An answer older than the relay keeps a route is no answer anymore.
        let old = Some(now - LAST_ANSWER_MAX_AGE - Duration::from_secs(1));
        assert!(!stands_in(old, &anyhow::anyhow!("connection refused"), now));
        assert!(!stands_in(None, &anyhow::anyhow!("connection refused"), now));
    }

    struct NoPlayers;

    impl Events for NoPlayers {
        fn session(&self, _: u64, _: &Preamble) {}
        fn data(&self, _: u64, _: &[u8]) {}
        fn writable(&self, _: u64) {}
        fn closed(&self, _: u64, _: &str) {}
    }

    /// What the fake API heard: a control channel message, or the head of an HTTP request.
    #[derive(Debug)]
    enum Heard {
        Message(serde_json::Value),
        Request(String),
    }

    /// An API on loopback: the control channel at `/v1/connect`, passing on what the connector says and sending what
    /// the test says; any other request is answered `200 []`.
    async fn fake_api() -> (
        String,
        tokio::sync::mpsc::UnboundedReceiver<Heard>,
        tokio::sync::mpsc::UnboundedSender<serde_json::Value>,
    ) {
        use futures_util::{SinkExt, StreamExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_tungstenite::tungstenite::Message;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let (heard, hearing) = tokio::sync::mpsc::unbounded_channel();
        let (say, said) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
        tokio::spawn(async move {
            let mut said = Some(said);
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut peeked = [0; 64];
                let read = stream.peek(&mut peeked).await.unwrap();
                if peeked[..read].starts_with(b"GET /v1/connect") {
                    let mut said = said.take().expect("one control channel");
                    let heard = heard.clone();
                    tokio::spawn(async move {
                        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                        loop {
                            tokio::select! {
                                Some(message) = said.recv() => socket.send(Message::text(message.to_string())).await.unwrap(),
                                Some(Ok(Message::Text(text))) = socket.next() => {
                                    let _ = heard.send(Heard::Message(serde_json::from_str(&text).unwrap()));
                                }
                                else => break,
                            }
                        }
                    });
                    continue;
                }
                let mut request = Vec::new();
                let mut buffer = [0; 4096];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let read = stream.read(&mut buffer).await.unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                let _ = heard.send(Heard::Request(String::from_utf8_lossy(&request).into_owned()));
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n[]")
                    .await
                    .unwrap();
            }
        });
        (base, hearing, say)
    }

    async fn next(hearing: &mut tokio::sync::mpsc::UnboundedReceiver<Heard>, within: Duration) -> Heard {
        tokio::time::timeout(within, hearing.recv())
            .await
            .expect("the API heard nothing")
            .expect("the API stopped")
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..100 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("{what} never happened");
    }

    /// A connector of its own against `base`, with its key in a folder named after `name`.
    async fn connector(name: &str, base: &str) -> (Connector, PathBuf) {
        let directory = std::env::temp_dir().join(format!("minekube-connector-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        let config: Config = serde_json::from_value(serde_json::json!({
            "key": directory.join("instance.key"), "relays": [], "directory": { "api": base }, "platform": "paper", "version": "26.3",
        }))
        .unwrap();
        (Connector::start(config, Arc::new(NoPlayers)).await.unwrap(), directory)
    }

    fn managed(connector: &Connector) -> serde_json::Value {
        serde_json::from_str(&connector.instance()).unwrap()
    }

    #[tokio::test]
    async fn keeps_its_self_reports_the_bundles_it_runs_and_signs_a_bundles_request_to_its_own_network() {
        let (base, mut hearing, say) = fake_api().await;
        let (connector, directory) = connector("self", &base).await;
        let Heard::Message(hello) = next(&mut hearing, Duration::from_secs(5)).await else {
            panic!("no Hello")
        };
        assert_eq!(hello["_tag"], "Hello");
        // In no network yet: nothing to ask the API for, and not known yet whether it is managed.
        assert!(connector.api_request("GET", "/v1/networks/dev/instances", None).unwrap().is_none());
        assert_eq!(connector.bundle_network(), None);
        assert_eq!(managed(&connector), serde_json::json!({ "_tag": "Unknown" }));

        say.send(serde_json::json!({ "_tag": "Welcome", "network": "dev" })).unwrap();
        say.send(
            serde_json::json!({ "_tag": "Self", "name": "round-7", "generation": 3, "definition": "bedwars", "input": { "map": "castle", "teams": [2, 2] } }),
        )
        .unwrap();
        until("Self", || managed(&connector)["_tag"] == "Managed").await;
        assert_eq!(connector.bundle_network().as_deref(), Some("dev"));
        let round = serde_json::json!({ "_tag": "Managed", "name": "round-7", "generation": 3, "definition": "bedwars", "input": { "map": "castle", "teams": [2, 2] } });
        assert_eq!(managed(&connector), round);
        // The bundles that follow Self leave it as it is.
        say.send(serde_json::json!({ "_tag": "Bundles", "bundles": [] })).unwrap();
        until("Bundles", || connector.shared.bundles.borrow().is_some()).await;
        assert_eq!(managed(&connector), round);

        // The runtime says what it runs: reported at once, sorted and once each, not at the next 10 s tick.
        let (a, b) = ("ab".repeat(32), "01".repeat(32));
        connector.running([a.as_str(), b.as_str(), a.as_str()]).unwrap();
        let Heard::Message(report) = next(&mut hearing, Duration::from_secs(2)).await else {
            panic!("no Report")
        };
        assert_eq!(report["_tag"], "Report");
        assert_eq!(report["bundles"], serde_json::json!([b, a]));
        assert!(connector.running(["not a digest"]).is_err());

        // A bundle's request to its own network's instances goes out signed with the instance's key.
        let asking = connector
            .api_request("GET", "/v1/networks/dev/instances?selector=game%3Dbedwars", None)
            .unwrap()
            .unwrap();
        let answer = asking.await.unwrap();
        assert_eq!((answer.status, answer.body), (200, b"[]".to_vec()));
        let Heard::Request(head) = next(&mut hearing, Duration::from_secs(2)).await else {
            panic!("no request")
        };
        assert!(
            head.starts_with("GET /v1/networks/dev/instances?selector=game%3Dbedwars HTTP/1.1\r\n"),
            "{head}"
        );
        assert!(head.to_ascii_lowercase().contains(&format!("{}: {}", api::ID_HEADER, connector.id())), "{head}");
        // Anything else is refused before it is sent.
        assert!(connector.api_request("GET", "/v1/networks/other/instances", None).is_err());
        assert!(connector.api_request("GET", "/v1/peers", None).is_err());

        // In another network, what the API said in this one no longer holds.
        say.send(serde_json::json!({ "_tag": "Welcome", "network": "other" })).unwrap();
        until("Welcome", || connector.network().as_deref() == Some("other")).await;
        assert_eq!(connector.bundle_network().as_deref(), Some("other"));
        assert_eq!(managed(&connector), serde_json::json!({ "_tag": "Unknown" }));

        // Waiting to be claimed again, it is in no network and no managed instance.
        say.send(serde_json::json!({ "_tag": "Unclaimed", "code": "ABCD-EFGH", "expiresAt": 0 }))
            .unwrap();
        until("Unclaimed", || managed(&connector)["_tag"] == "NotManaged").await;
        assert_eq!(connector.bundle_network(), None);
        assert!(connector.api_request("GET", "/v1/networks/dev/instances", None).unwrap().is_none());
        connector.stop().await;
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn reports_at_once_when_the_platform_starts_or_stops_taking_players() {
        let (base, mut hearing, _say) = fake_api().await;
        let directory = std::env::temp_dir().join(format!("minekube-connector-ready-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        let mut config: Config = serde_json::from_value(serde_json::json!({
            "key": directory.join("instance.key"), "relays": [], "directory": { "api": base }, "platform": "paper", "version": "26.3",
        }))
        .unwrap();
        // As the C ABI starts a platform: a server still loading its worlds takes no players, from its Hello on.
        config.load = Some(Load {
            ready: false,
            players: 0,
            max_players: 0,
        });
        let connector = Connector::start(config, Arc::new(NoPlayers)).await.unwrap();
        let Heard::Message(hello) = next(&mut hearing, Duration::from_secs(5)).await else {
            panic!("no Hello")
        };
        assert_eq!(
            (&hello["_tag"], &hello["load"]["ready"]),
            (&serde_json::json!("Hello"), &serde_json::json!(false))
        );
        // Once it takes players, the API hears it at once.
        connector.report(Load {
            ready: true,
            players: 0,
            max_players: 20,
        });
        let Heard::Message(ready) = next(&mut hearing, Duration::from_secs(2)).await else {
            panic!("no Report")
        };
        assert_eq!(
            (&ready["_tag"], &ready["load"]["ready"]),
            (&serde_json::json!("Report"), &serde_json::json!(true))
        );
        // Its players come with the next report, every 10 s.
        connector.report(Load {
            ready: true,
            players: 3,
            max_players: 20,
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(500), hearing.recv()).await.is_err(),
            "reported at once"
        );
        // Once it no longer takes them, at once again.
        connector.report(Load {
            ready: false,
            players: 3,
            max_players: 20,
        });
        let Heard::Message(stopped) = next(&mut hearing, Duration::from_secs(2)).await else {
            panic!("no Report")
        };
        assert_eq!(
            (&stopped["load"]["ready"], &stopped["load"]["players"]),
            (&serde_json::json!(false), &serde_json::json!(3))
        );
        connector.stop().await;
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn names_no_network_to_its_bundles_without_an_api() {
        let directory = std::env::temp_dir().join(format!("minekube-connector-file-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("directory.json"), "[]").unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "key": directory.join("instance.key"), "relays": [], "network": "dev", "directory": { "file": directory.join("directory.json") },
        }))
        .unwrap();
        let connector = Connector::start(config, Arc::new(NoPlayers)).await.unwrap();
        // Its network is a file's word: no API answers for it, so its bundles have none to ask.
        assert_eq!(connector.network().as_deref(), Some("dev"));
        assert_eq!(connector.bundle_network(), None);
        connector.stop().await;
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn is_no_managed_instance_once_the_first_bundles_after_welcome_came_without_self() {
        let (base, mut hearing, say) = fake_api().await;
        let (connector, directory) = connector("joined", &base).await;
        next(&mut hearing, Duration::from_secs(5)).await;
        say.send(serde_json::json!({ "_tag": "Welcome", "network": "dev" })).unwrap();
        until("Welcome", || connector.network().is_some()).await;
        // Self may still come: the bundles have not.
        assert_eq!(managed(&connector), serde_json::json!({ "_tag": "Unknown" }));
        say.send(serde_json::json!({ "_tag": "Bundles", "bundles": [] })).unwrap();
        until("Bundles", || managed(&connector)["_tag"] == "NotManaged").await;
        // A Self later in the session, as when the API makes it a managed instance, still counts.
        say.send(serde_json::json!({ "_tag": "Self", "name": "lobby", "generation": 1 })).unwrap();
        until("Self", || managed(&connector)["_tag"] == "Managed").await;
        assert_eq!(managed(&connector), serde_json::json!({ "_tag": "Managed", "name": "lobby", "generation": 1 }));
        // A later Welcome on the same channel starts over: its bundles without a Self say it is not managed.
        say.send(serde_json::json!({ "_tag": "Welcome", "network": "dev", "labels": { "game": "lobby" } }))
            .unwrap();
        say.send(serde_json::json!({ "_tag": "Bundles", "bundles": [] })).unwrap();
        until("Bundles after Welcome", || managed(&connector)["_tag"] == "NotManaged").await;
        // And with a Self between them, it stays managed.
        say.send(serde_json::json!({ "_tag": "Welcome", "network": "dev" })).unwrap();
        say.send(serde_json::json!({ "_tag": "Self", "name": "lobby", "generation": 2 })).unwrap();
        say.send(serde_json::json!({ "_tag": "Bundles", "bundles": [] })).unwrap();
        until("Self", || managed(&connector)["generation"] == 2).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(managed(&connector), serde_json::json!({ "_tag": "Managed", "name": "lobby", "generation": 2 }));
        connector.stop().await;
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn refuses_a_bundles_request_while_too_many_are_in_flight() {
        let (base, mut hearing, say) = fake_api().await;
        let (connector, directory) = connector("in-flight", &base).await;
        next(&mut hearing, Duration::from_secs(5)).await;
        say.send(serde_json::json!({ "_tag": "Welcome", "network": "dev" })).unwrap();
        until("Welcome", || connector.network().is_some()).await;
        let ask = || connector.api_request("GET", "/v1/networks/dev/instances", None);
        // Each request holds its place until its answer came or it was dropped.
        let mut asking: Vec<Asking> = (0..MAX_PROXIED_IN_FLIGHT).map(|_| ask().unwrap().unwrap()).collect();
        let Err(refused) = ask() else {
            panic!("one more request than may be in flight went out")
        };
        assert!(format!("{refused:#}").contains("too many requests in flight"), "{refused:#}");
        assert_eq!(asking.pop().unwrap().await.unwrap().status, 200);
        let again = ask().unwrap().unwrap();
        assert_eq!(again.await.unwrap().status, 200);
        drop(asking);
        assert!(ask().unwrap().is_some());

        // Long-polls have half of the places, so the other requests always have some.
        let poll = || connector.api_request("GET", "/v1/networks/dev/instances?after=1&wait=25", None);
        let polling: Vec<Asking> = (0..MAX_PROXIED_LONG_POLLS).map(|_| poll().unwrap().unwrap()).collect();
        let Err(refused) = poll() else {
            panic!("one more long-poll than may be in flight went out")
        };
        assert!(format!("{refused:#}").contains("too many long-polls in flight"), "{refused:#}");
        let other = ask().unwrap().unwrap();
        drop(polling);
        assert!(poll().unwrap().is_some());
        drop(other);
        connector.stop().await;
        let _ = std::fs::remove_dir_all(&directory);
    }
}
