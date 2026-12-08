//! The relay: takes Java connections, reads the host from the handshake, picks an instance that serves
//! it and passes the bytes to that instance's connector on an iroh stream. It also runs an iroh relay
//! server, the home relay of connectors without a direct path, and dials connectors through it.
//!
//! It understands nothing after the handshake, except while it holds a join for an instance that is starting
//! ([`hold`]). When no instance is reachable it answers a server list ping with "offline" and a join with a
//! disconnect message.

pub mod hold;

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result};
use connect_wire::{
    handshake::{self, Handshake, Intent},
    preamble::Preamble,
    reply,
};
use hold::{Full, Held, Holding, Holds};
use iroh::{Endpoint, EndpointId, RelayMode, RelayUrl, endpoint::presets};
use iroh_relay::server::{self as relay_server, RelayUrls};
use minekube_connector::{
    dial::{OPEN_TIMEOUT, Pool},
    directory::{self, InstanceExt, Route},
    silence::{self, ANSWER_WARNING, Limiter},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::watch,
};
use tracing::{debug, info, warn};

/// How long a route answer is used before it is renewed in the background: about as long as an
/// instance that went away still gets players, until the API pushes changes.
const ROUTE_FRESH: Duration = Duration::from_secs(1);
/// How long a route that places nobody is trusted: a restarting instance is back within this long.
const EMPTY_ROUTE_FRESH: Duration = Duration::from_millis(250);
/// The most hosts the route cache holds. When it is full, routes nobody used for [`ROUTE_IDLE`] and
/// stale answers that placed nobody make room; a host that still finds none is looked up uncached.
const MAX_ROUTES: usize = 10_000;
/// How long a route nobody asks for stays cached, serving players while the directory is unreachable.
const ROUTE_IDLE: Duration = Duration::from_secs(600);
/// The most lookups of hosts the cache does not know that run at once: players choose the host, so a flood of
/// made-up ones must not become a flood of API requests.
pub const MAX_LOOKUPS: usize = 64;
/// How long a player waits for a turn to look up a host before hearing to try again.
const LOOKUP_WAIT: Duration = Duration::from_secs(2);
/// How long a login waits for another login's wake of the same host before hearing to try again.
const WAKE_WAIT: Duration = Duration::from_secs(10);
/// How often the relay says how many players left normally: one line for all of them, not one each.
const SUMMARY: Duration = Duration::from_secs(60);

/// What a player hears for a host that names no network.
const NOWHERE: &str = "This address does not lead to a Minekube network.";
/// What a player hears while the API does not answer for a host the cache does not know.
const LOOKUP_FAILED: &str = "Minekube cannot look up this address right now. Try again in a moment.";
/// What the server list shows while an instance of the network starts.
const STARTING: &str = "Starting…";
/// What the server list shows for a network whose instances sleep until a player comes: a ping never wakes them.
const ASLEEP: &str = "Asleep. Join to start it, which can take up to a minute.";

/// What a player hears when no instance of `network` takes them. A route that says why (`unavailable`, the API's
/// reason) names it: a network at its quota, or whose instance no host can place, is full; one without a host or whose
/// instance failed says so. A reason this relay does not know yet gets the plain answer.
fn unreachable(network: &str, unavailable: Option<&str>) -> String {
    match unavailable {
        Some("OverQuota" | "Unschedulable") => format!("{network} is full right now. Try again in a minute."),
        Some("NoHost") => format!("{network} has no host to start a server on. Try again later."),
        Some("CrashLoop") => format!("The server of {network} keeps crashing. Try again later."),
        Some("NeverJoined") => format!("The server of {network} did not start in time. Try again later."),
        Some("Unsupported") => format!("The server of {network} cannot run on its host. Try again later."),
        Some("HostLost") => format!("The server of {network} lost its host. Try again in a minute."),
        Some("EulaNotAccepted") => format!("The server of {network} cannot start: its host has not accepted the Minecraft EULA."),
        _ => format!("No server of {network} is reachable right now. Try again in a moment."),
    }
}

pub struct Config {
    /// Where players connect (Java TCP).
    pub listen: SocketAddr,
    /// Where the iroh relay server listens: plain HTTP, which serves the relay itself without `tls`, and
    /// only iroh's captive portal check with it.
    pub relay_listen: SocketAddr,
    /// The URL connectors use for this relay; defaults to `https://<domain>` with `tls`, else `http://<relay_listen>`.
    pub relay_url: Option<String>,
    /// HTTPS for the iroh relay, with a certificate from Let's Encrypt. In production connectors reach it over the
    /// internet and expect a certificate their platform trusts.
    pub tls: Option<Tls>,
    /// The relay's key file, made on first start; its public key is how connectors recognize it.
    pub key: PathBuf,
    pub directory: directory::Shared,
    /// The domain networks are addressed under: players reach network `n` at `n.<domain>`, its entry, and a
    /// hostname `h` of it at `h.n.<domain>`, which the directory answers with the network's route for `h` or else its
    /// managed instance `h`. The relay asks the directory about no other host.
    pub domain: String,
    /// The network whose entry answers every host outside the domain (`localhost`, IPs). Development only.
    pub default_network: Option<String>,
}

/// The iroh relay over HTTPS. The relay asks Let's Encrypt for a certificate for `domain` itself (TLS-ALPN-01
/// on `https_listen`, which must be port 443 from the internet) and renews it; `cache` keeps it across restarts,
/// so a restart does not count against Let's Encrypt's rate limits.
pub struct Tls {
    pub https_listen: SocketAddr,
    pub domain: String,
    pub cache: PathBuf,
    /// An address Let's Encrypt writes to about the certificate, as `mailto:…`.
    pub contact: Option<String>,
    /// Let's Encrypt's production directory; its staging one otherwise, whose certificates nobody trusts.
    pub production: bool,
}

/// Routes by host, renewed in the background once stale, kept when the directory is unreachable, and
/// never more than [`MAX_ROUTES`].
#[derive(Default)]
struct Routes {
    entries: Mutex<HashMap<String, Cached>>,
    renewing: Mutex<std::collections::HashSet<String>>,
}

struct Cached {
    /// When the relay asked the directory for this answer: what orders answers, so a later question's stays.
    asked: Instant,
    /// When the directory gave this answer: what it is fresh from.
    answered: Instant,
    /// When a player last asked for it.
    used: Instant,
    route: Option<Route>,
}

/// A cached answer, as [`Routes::get`] gives it.
struct Answer {
    asked: Instant,
    answered: Instant,
    route: Option<Route>,
}

fn places(route: &Option<Route>) -> bool {
    route.as_ref().is_some_and(|route| route.instances.iter().any(|i| i.takes_players()))
}

impl Routes {
    /// The cached answer for `host`, when the relay asked for it and when it came.
    fn get(&self, host: &str) -> Option<Answer> {
        let mut entries = self.entries.lock().expect("routes lock");
        let cached = entries.get_mut(host)?;
        cached.used = Instant::now();
        Some(Answer {
            asked: cached.asked,
            answered: cached.answered,
            route: cached.route.clone(),
        })
    }

    /// Keeps the answer to a question the relay asked at `asked`, given at `now`, unless the cache has the answer to a
    /// later question.
    fn put(&self, host: &str, route: Option<Route>, asked: Instant, now: Instant) {
        let mut entries = self.entries.lock().expect("routes lock");
        if entries.get(host).is_some_and(|cached| cached.asked > asked) {
            return;
        }
        if entries.len() >= MAX_ROUTES && !entries.contains_key(host) {
            entries.retain(|_, cached| {
                if places(&cached.route) {
                    now.duration_since(cached.used) < ROUTE_IDLE
                } else {
                    now.duration_since(cached.answered) < EMPTY_ROUTE_FRESH
                }
            });
            if entries.len() >= MAX_ROUTES {
                return;
            }
        }
        let used = entries.get(host).map_or(now, |cached| cached.used);
        entries.insert(
            host.to_string(),
            Cached {
                asked,
                answered: now,
                used,
                route,
            },
        );
    }

    /// Forgets the answer for `host` the relay asked for at `asked`, but not a later one.
    fn forget(&self, host: &str, asked: Instant) {
        let mut entries = self.entries.lock().expect("routes lock");
        if entries.get(host).is_some_and(|cached| cached.asked == asked) {
            entries.remove(host);
        }
    }
}

struct Shared {
    directory: directory::Shared,
    domain: String,
    default_network: Option<String>,
    routes: Routes,
    pool: Pool,
    streams: AtomicUsize,
    /// Joins that ended normally since the last summary; abnormal ends get a line each.
    left: AtomicU64,
    /// Warnings about instances that leave a player unanswered, per instance.
    silences: Limiter,
    /// Lines about joins that ended abnormally, per instance.
    endings: Limiter,
    /// Warnings players can cause (a failed lookup, a stream that did not open), per kind and instance.
    warnings: Limiter,
    /// Turns for lookups of hosts the cache does not know ([`MAX_LOOKUPS`]).
    lookups: tokio::sync::Semaphore,
    /// Joins held while an instance starts.
    holds: Arc<Holds>,
    /// One turn per host to ask the directory to wake an instance, with the last answer and when it came: logins
    /// that find the host asleep at once wait for the one that asks, and take its answer.
    waking: Mutex<HashMap<String, Arc<Waking>>>,
    /// One turn per host to ask the directory again for logins whose stale route led nowhere, with the last answer
    /// and when it came: logins that need it at once share one question.
    refreshing: Mutex<HashMap<String, Arc<Refreshing>>>,
}

/// A DNS label, as network names are.
fn is_label(text: &str) -> bool {
    (1..=63).contains(&text.len())
        && text.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && !text.starts_with('-')
        && !text.ends_with('-')
}

/// What to ask the directory for a typed host: the host itself when it names a network under `domain`
/// (`<network>.<domain>`) or a hostname of one (`<hostname>.<network>.<domain>`: a route of the network's, or a
/// managed instance of that name), which the directory resolves, the default network for any other host in
/// development, and nothing otherwise.
fn target<'a>(domain: &str, default_network: Option<&'a str>, host: &'a str) -> Option<&'a str> {
    match host.strip_suffix(domain).and_then(|rest| rest.strip_suffix('.')) {
        Some(names) if names.split('.').count() <= 2 && names.split('.').all(is_label) => Some(host),
        _ => default_network,
    }
}

impl Shared {
    /// The route for `host`: from the cache while fresh, the stale answer while a renewal runs, and the
    /// directory for a host seen for the first time. A route that places nobody is asked again after
    /// 250 ms, before answering: the player waits for the instance that is just coming back, not a second.
    async fn route(self: &Arc<Self>, host: &str) -> Result<Routed> {
        match self.routes.get(host) {
            Some(Answer { asked, answered, route }) if answered.elapsed() < if places(&route) { ROUTE_FRESH } else { EMPTY_ROUTE_FRESH } => Ok(Routed {
                route,
                stale: false,
                at: asked,
            }),
            Some(Answer { asked, route, .. }) if places(&route) => {
                if self.routes.renewing.lock().expect("renewing lock").insert(host.to_string()) {
                    let shared = self.clone();
                    let host = host.to_string();
                    tokio::spawn(async move {
                        // An answer that comes after a later one, as a wake's, does not replace it.
                        let asked = Instant::now();
                        match shared.directory.route(&host, false).await {
                            Ok(route) => shared.routes.put(&host, route, asked, Instant::now()),
                            Err(error) => {
                                if let Some(held) = shared.warnings.allow("renew", Instant::now()) {
                                    warn!(%host, "renewing the route failed, keeping the last one: {error:#}{}", silence::held_back(held));
                                }
                            }
                        }
                        shared.routes.renewing.lock().expect("renewing lock").remove(&host);
                    });
                }
                Ok(Routed { route, stale: true, at: asked })
            }
            _ => self.look_up(host).await,
        }
    }

    /// The route for `host` from the directory, past the cache, which it replaces.
    async fn look_up(self: &Arc<Self>, host: &str) -> Result<Routed> {
        let _turn = tokio::time::timeout(LOOKUP_WAIT, self.lookups.acquire())
            .await
            .context("too many lookups at once")?
            .context("the relay is stopping")?;
        let at = Instant::now();
        let route = self.directory.route(host, false).await?;
        self.routes.put(host, route.clone(), at, Instant::now());
        Ok(Routed { route, stale: false, at })
    }

    /// The route for `host` from the directory, past the cache, for a login whose stale route led nowhere. One login
    /// per host asks at a time; one that waited for it takes the answer it got, whatever that says, so logins that
    /// find the same instances gone ask once. It waits at most [`WAKE_WAIT`].
    async fn refresh(self: &Arc<Self>, host: &str) -> Result<Routed> {
        let asked = Instant::now();
        let turn = Turn::take(&self.refreshing, host);
        let mut last = tokio::time::timeout(WAKE_WAIT, turn.state.last.lock())
            .await
            .context("another login's lookup did not end in time")?;
        if let Some((at, answer)) = last.as_ref()
            && *at > asked
        {
            return answer.clone().map_err(|error| anyhow::anyhow!("{error}"));
        }
        let answer = self.look_up(host).await;
        *last = Some((Instant::now(), answer.as_ref().map(Routed::clone).map_err(|error| format!("{error:#}"))));
        answer
    }

    /// The route for `host` for a login that found no instance to go to, on a route that says an instance
    /// would wake (`sleeping`): from the directory, never the cache, asking it to wake that instance. One login
    /// per host asks at a time; one that waited for it takes the answer it got, whatever that says, so logins
    /// never ask one after another, as when the network may not start more. It waits at most [`WAKE_WAIT`]. The
    /// answer replaces the cached route.
    async fn wake(self: &Arc<Self>, host: &str) -> Result<Option<Route>> {
        let asked = Instant::now();
        let turn = Turn::take(&self.waking, host);
        let mut last = tokio::time::timeout(WAKE_WAIT, turn.state.last.lock())
            .await
            .context("another login's wake did not end in time")?;
        if let Some((at, route)) = last.as_ref()
            && *at > asked
        {
            return Ok(route.clone());
        }
        let _lookup = tokio::time::timeout(LOOKUP_WAIT, self.lookups.acquire())
            .await
            .context("too many lookups at once")?
            .context("the relay is stopping")?;
        let at = Instant::now();
        let route = self.directory.route(host, true).await?;
        self.routes.put(host, route.clone(), at, Instant::now());
        *last = Some((Instant::now(), route.clone()));
        Ok(route)
    }
}

/// A route as [`Shared::route`] gives it: `stale` when it came from the cache past [`ROUTE_FRESH`], served while a
/// renewal runs, so the instances it names may be gone, as one that went to sleep since; `at` when the relay asked
/// for it.
#[derive(Clone)]
struct Routed {
    route: Option<Route>,
    stale: bool,
    at: Instant,
}

/// A host's turn to wake an instance: the last answer, and when it came.
#[derive(Default)]
struct Waking {
    last: tokio::sync::Mutex<Option<(Instant, Option<Route>)>>,
}

/// A host's turn to look up its route again after a stale one led nowhere: the last answer, and when it came.
#[derive(Default)]
struct Refreshing {
    last: tokio::sync::Mutex<Option<(Instant, std::result::Result<Routed, String>)>>,
}

/// A login's share of a host's turn in `turns`, to wake its instance ([`Shared::wake`]) or look up its route again
/// ([`Shared::refresh`]). The last share to go, however its login ended, takes the host's turn out of the map: only
/// hosts some login waits on hold one.
struct Turn<'a, T> {
    turns: &'a Mutex<HashMap<String, Arc<T>>>,
    host: &'a str,
    state: Arc<T>,
}

impl<'a, T: Default> Turn<'a, T> {
    fn take(turns: &'a Mutex<HashMap<String, Arc<T>>>, host: &'a str) -> Self {
        let state = turns.lock().expect("turns lock").entry(host.to_string()).or_default().clone();
        Self { turns, host, state }
    }
}

impl<T> Drop for Turn<'_, T> {
    fn drop(&mut self) {
        let mut turns = self.turns.lock().expect("turns lock");
        // This share and the map's: nobody else waits.
        if Arc::strong_count(&self.state) == 2 {
            turns.remove(self.host);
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
    summary: tokio::task::JoinHandle<()>,
}

impl Relay {
    pub async fn start(config: Config) -> Result<Self> {
        Self::start_with(config, Holding::default()).await
    }

    /// [`Relay::start`] with other times and limits for held joins.
    pub async fn start_with(config: Config, holding: Holding) -> Result<Self> {
        let key = minekube_connector::key::load_or_create(&config.key)?;

        let http = std::net::TcpListener::bind(config.relay_listen).with_context(|| format!("binding {}", config.relay_listen))?;
        let relay_url: RelayUrl = match (&config.relay_url, &config.tls) {
            (Some(url), _) => url.clone(),
            (None, Some(tls)) => format!("https://{}", tls.domain),
            (None, None) => format!("http://{}", http.local_addr().expect("bound")),
        }
        .parse()
        .context("relay URL")?;
        let mut relay = relay_server::RelayConfig::from_http_listener(http)?;
        relay.relay_urls = Some(RelayUrls::new([relay_url.clone()]).context("relay URL")?);
        if let Some(tls) = &config.tls {
            let mut acme = relay_server::AcmeConfig::letsencrypt(tls.production)
                .domains(vec![tls.domain.clone()])
                .cache_path(tls.cache.clone());
            if let Some(contact) = &tls.contact {
                acme = acme.contact(vec![contact.clone()]);
            }
            let server_config_builder = rustls::ServerConfig::builder_with_provider(iroh::tls::default_provider())
                .with_safe_default_protocol_versions()
                .context("TLS versions")?
                .with_no_client_auth();
            let https = std::net::TcpListener::bind(tls.https_listen).with_context(|| format!("binding {}", tls.https_listen))?;
            relay.tls = Some(relay_server::TlsConfig::from_https_listener(
                https,
                relay_server::CertConfig::LetsEncrypt {
                    acme_config: acme,
                    server_config_builder,
                },
            )?);
        }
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
            domain: config.domain,
            default_network: config.default_network,
            routes: Routes::default(),
            pool: Pool::new(endpoint.clone()),
            streams: AtomicUsize::new(0),
            left: AtomicU64::new(0),
            silences: Limiter::default(),
            endings: Limiter::default(),
            warnings: Limiter::default(),
            lookups: tokio::sync::Semaphore::new(MAX_LOOKUPS),
            holds: Arc::new(Holds::new(holding)),
            waking: Mutex::default(),
            refreshing: Mutex::default(),
        });
        let accept = tokio::spawn(accept(listener, shared.clone()));
        let summary = tokio::spawn(summarize(shared.clone()));
        info!(%listen, relay = %relay_url, id = %endpoint.id(), "relay started");
        Ok(Self {
            listen,
            relay_url,
            id: endpoint.id(),
            shared,
            endpoint,
            server,
            accept,
            summary,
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
        self.summary.abort();
        self.endpoint.close().await;
        let _ = self.server.shutdown().await;
    }
}

/// Says every [`SUMMARY`] how many players left normally, if any did.
async fn summarize(shared: Arc<Shared>) {
    let mut ticks = tokio::time::interval(SUMMARY);
    ticks.tick().await;
    loop {
        ticks.tick().await;
        let left = shared.left.swap(0, Ordering::Relaxed);
        if left > 0 {
            info!(
                left,
                streams = shared.streams.load(Ordering::Relaxed),
                "players left normally in the last {SUMMARY:?}"
            );
        }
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
    let Some(target) = target(&shared.domain, shared.default_network.as_deref(), &handshake.host) else {
        return refuse(&mut stream, &handshake, NOWHERE).await;
    };
    let routed = match shared.route(target).await {
        Ok(routed) => routed,
        Err(error) => {
            if let Some(held) = shared.warnings.allow("lookup", Instant::now()) {
                warn!(host = %handshake.host, "looking up the route failed: {error:#}{}", silence::held_back(held));
            }
            return refuse(&mut stream, &handshake, LOOKUP_FAILED).await;
        }
    };
    let Some(route) = routed.route else {
        return refuse(&mut stream, &handshake, NOWHERE).await;
    };
    let (network, skipped, unavailable) = match join(&shared, &mut stream, &handshake, target, route.clone(), routed.stale, client).await? {
        Joined::Done => return Ok(()),
        Joined::Unreachable { network, skipped, unavailable } => (network, skipped, unavailable),
    };
    if !routed.stale {
        // The route may name an instance that is gone: the next player asks the API again.
        shared.routes.forget(target, routed.at);
        return refuse(&mut stream, &handshake, &unreachable(&network, unavailable.as_deref())).await;
    }
    // A route from a stale cache may name instances gone since, as one that went to sleep: once all it names failed,
    // the login asks the directory again, past the cache, as a first lookup does, and may wake and wait.
    match shared.refresh(target).await {
        Ok(Routed { route: None, .. }) => refuse(&mut stream, &handshake, NOWHERE).await,
        Ok(Routed { route: Some(route), at, .. }) => match join(&shared, &mut stream, &handshake, target, route, false, client).await? {
            Joined::Done => Ok(()),
            Joined::Unreachable { network, unavailable, .. } => {
                shared.routes.forget(target, at);
                refuse(&mut stream, &handshake, &unreachable(&network, unavailable.as_deref())).await
            }
        },
        // The directory does not answer: the stale route is all the relay knows, and it stays. The instances it
        // skipped as closed may be back, as a server restarted with its key: it dials them after all.
        Err(error) => {
            if let Some(held) = shared.warnings.allow("lookup", Instant::now()) {
                warn!(host = %handshake.host, "looking up the route again failed: {error:#}{}", silence::held_back(held));
            }
            if skipped && let Joined::Done = join(&shared, &mut stream, &handshake, target, route, false, client).await? {
                return Ok(());
            }
            // Why the stale route led nowhere may be over by now: no reason the API does not say now.
            refuse(&mut stream, &handshake, &unreachable(&network, None)).await
        }
    }
}

/// How a join along one route ended: done (joined, refused or left), or with none of its instances reachable, some
/// of them `skipped` as closed without a try, and why, when the route said (`Route::unavailable`).
enum Joined {
    Done,
    Unreachable {
        network: String,
        skipped: bool,
        unavailable: Option<String>,
    },
}

/// Joins the player along `route`: wakes an instance that sleeps and holds the login while one starts, then opens a
/// stream to the first instance that takes it. Of a `stale` route it skips the instances whose connection is known
/// to be closed, without waiting for them.
async fn join(
    shared: &Arc<Shared>,
    stream: &mut TcpStream,
    handshake: &Handshake,
    target: &str,
    route: Route,
    stale: bool,
    client: SocketAddr,
) -> Result<Joined> {
    // A login that finds no instance, on a route that says one would wake, wakes it: the network's instances may
    // sleep until a player comes. Only logins wake, never a server list's ping; any other route stays as cached.
    let route =
        if directory::candidates(&route.instances).is_empty() && route.sleeping == Some(true) && matches!(handshake.intent, Intent::Login | Intent::Transfer) {
            match shared.wake(target).await {
                Ok(Some(woken)) => woken,
                Ok(None) => route,
                Err(error) => {
                    if let Some(held) = shared.warnings.allow("lookup", Instant::now()) {
                        warn!(host = %handshake.host, "waking an instance failed: {error:#}{}", silence::held_back(held));
                    }
                    route
                }
            }
        } else {
            route
        };
    if directory::candidates(&route.instances).is_empty() && route.sleeping == Some(true) && matches!(handshake.intent, Intent::Status) {
        return refuse(stream, handshake, ASLEEP).await.map(|()| Joined::Done);
    }
    // What the client sent while held, passed on before anything else.
    let mut replay = bytes::Bytes::new();
    let route = if directory::candidates(&route.instances).is_empty() && route.starting == Some(true) {
        match handshake.intent {
            Intent::Status => return refuse(stream, handshake, STARTING).await.map(|()| Joined::Done),
            Intent::Login | Intent::Transfer => match held(shared, stream, handshake, target, route, client).await? {
                Some((route, buffered)) => {
                    replay = buffered;
                    route
                }
                None => return Ok(Joined::Done),
            },
            Intent::Other(_) => route,
        }
    } else {
        route
    };
    let preamble = Preamble {
        client,
        host: handshake.host.clone(),
        network: route.network.to_string(),
        handshake: handshake.raw.clone(),
    };
    let mut skipped = false;
    for instance in directory::candidates(&route.instances) {
        let Ok(addr) = instance.endpoint_addr() else { continue };
        // An instance of a stale route whose connection closed may be gone, as a server that went to sleep: a fresh
        // route says where to go, without a wait for it.
        if stale && replay.is_empty() && shared.pool.closed(&addr.id) {
            debug!(instance = %*instance.id, "skipping an instance of a stale route whose connection closed");
            skipped = true;
            continue;
        }
        match tokio::time::timeout(OPEN_TIMEOUT, shared.pool.open(&addr, &preamble)).await {
            Ok(Ok((mut send, recv))) => {
                if let Err(error) = send.write_all(&replay).await {
                    if let Some(held) = shared.warnings.allow(&format!("open {}", *instance.id), Instant::now()) {
                        warn!(instance = %*instance.id, "passing on a held login failed: {error:#}{}", silence::held_back(held));
                    }
                    continue;
                }
                debug!(%client, host = %handshake.host, instance = %*instance.id, "stream open");
                let opened = Instant::now();
                shared.streams.fetch_add(1, Ordering::Relaxed);
                // A held player has spoken already: the wait for the instance's answer starts now.
                let (spoke, mut spoken) = watch::channel(!replay.is_empty());
                let (answered, answers) = watch::channel(false);
                let failed = Arc::new(OnceLock::new());
                let mut player = Noted::new(stream, Side::Player, spoke, failed.clone());
                let mut remote = Noted::new(tokio::io::join(recv, send), Side::Instance, answered, failed.clone());
                let copying = tokio::io::copy_bidirectional(&mut player, &mut remote);
                tokio::pin!(copying);
                // A server answers nothing to a bare handshake, so the wait starts once the player has said more.
                let unanswered = async {
                    if spoken.wait_for(|spoke| *spoke).await.is_err() {
                        std::future::pending::<()>().await;
                    }
                    tokio::time::sleep(ANSWER_WARNING).await;
                };
                let copied = tokio::select! {
                    copied = &mut copying => copied,
                    () = unanswered => {
                        if !*answers.borrow()
                            && let Some(held) = shared.silences.allow(&instance.id, Instant::now())
                        {
                            warn!(host = %handshake.host, instance = %*instance.id, "the instance has not answered a player within {ANSWER_WARNING:?}{}", silence::held_back(held));
                        }
                        copying.await
                    }
                };
                shared.streams.fetch_sub(1, Ordering::Relaxed);
                let copied = copied.map(|(from_player, to_player)| (from_player + replay.len() as u64, to_player));
                let join = Join {
                    spoke: *spoken.borrow(),
                    answered: *answers.borrow(),
                    failed: failed.get().copied(),
                };
                ended(shared, handshake, &instance.id, client, opened.elapsed(), join, &copied);
                copied?;
                return Ok(Joined::Done);
            }
            Ok(Err(error)) => {
                if let Some(held) = shared.warnings.allow(&format!("open {}", *instance.id), Instant::now()) {
                    warn!(instance = %*instance.id, "opening a stream failed: {error:#}{}", silence::held_back(held));
                }
            }
            Err(_) => {
                if let Some(held) = shared.warnings.allow(&format!("open {}", *instance.id), Instant::now()) {
                    warn!(instance = %*instance.id, "opening a stream took longer than {OPEN_TIMEOUT:?}{}", silence::held_back(held));
                }
            }
        }
    }
    Ok(Joined::Unreachable {
        network: route.network.to_string(),
        skipped,
        unavailable: route.unavailable,
    })
}

/// Holds a join for `target` while an instance starts. Gives the route that places the player and what the client
/// sent meanwhile, or `None` once the player was answered or left.
async fn held(
    shared: &Arc<Shared>,
    stream: &mut TcpStream,
    handshake: &Handshake,
    target: &str,
    route: Route,
    client: SocketAddr,
) -> Result<Option<(Route, bytes::Bytes)>> {
    let network = route.network.to_string();
    // Only a client that says who it is gets counted among the held.
    let Some(login) = hold::login_start(stream).await? else {
        debug!(%client, host = %handshake.host, "no Login Start in time to hold the join");
        return Ok(None);
    };
    let config = &shared.holds.config;
    let _turn = match shared.holds.enter(&network, client.ip()) {
        Ok(turn) => turn,
        Err(full) => {
            let message = match full {
                Full::Network => {
                    if let Some(held) = shared.warnings.allow(&format!("holds {network}"), Instant::now()) {
                        warn!(%network, "{} players wait for an instance to start, turning more away{}", config.per_network, silence::held_back(held));
                    }
                    format!("Too many players are waiting for {network} to start. Try again in a moment.")
                }
                Full::Client => {
                    debug!(%client, %network, "{} joins from this address wait already", config.per_client);
                    "Too many joins from your address are waiting. Try again in a moment.".to_string()
                }
                Full::Relay => {
                    if let Some(held) = shared.warnings.allow("holds", Instant::now()) {
                        warn!(
                            "{} players wait for instances to start, turning more away{}",
                            config.total,
                            silence::held_back(held)
                        );
                    }
                    "Too many players are waiting right now. Try again in a moment.".to_string()
                }
            };
            refuse_join(stream, &message).await?;
            return Ok(None);
        }
    };
    let lookup: hold::Lookup = {
        let shared = shared.clone();
        let target = target.to_string();
        Arc::new(move || {
            let shared = shared.clone();
            let target = target.clone();
            Box::pin(async move {
                let route = shared.route(&target).await.map(|routed| routed.route);
                if let Err(error) = &route
                    && let Some(held) = shared.warnings.allow("lookup", Instant::now())
                {
                    warn!(host = %target, "looking up the route for held players failed: {error:#}{}", silence::held_back(held));
                }
                route
            })
        })
    };
    let routes = shared.holds.watch(target, &route, lookup);
    debug!(%client, host = %handshake.host, %network, "holding a join while an instance starts");
    let started = Instant::now();
    let message = match hold::hold(stream, login, handshake.protocol, routes, config).await? {
        Held::Ready { route, replay } => {
            debug!(%client, host = %handshake.host, %network, "held a join for {:?}", started.elapsed());
            return Ok(Some((route, replay)));
        }
        Held::Left => {
            debug!(%client, host = %handshake.host, %network, "a held player left after {:?}", started.elapsed());
            return Ok(None);
        }
        Held::Deadline => {
            if let Some(held) = shared.warnings.allow(&format!("deadline {network}"), Instant::now()) {
                warn!(%network, "no instance took a held player within {:?}{}", config.deadline, silence::held_back(held));
            }
            format!("{network} did not start in time. Try again in a moment.")
        }
        Held::Stopped(Some(route)) => unreachable(&network, route.unavailable.as_deref()),
        Held::Stopped(None) => NOWHERE.to_string(),
        Held::Unanswered => {
            debug!(%client, host = %handshake.host, %network, "a held client stopped answering after {:?}", started.elapsed());
            format!("Your game stopped answering while {network} was starting. Join again.")
        }
        Held::Failed => LOOKUP_FAILED.to_string(),
    };
    refuse_join(stream, &message).await?;
    Ok(None)
}

/// Which side of a join failed first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    /// The player's TCP connection: a reset from a game closed mid-play, a scanner that gave up.
    Player,
    /// The stream to the instance: reset by it, or its connection lost.
    Instance,
}

/// What happened in a join, for [`ended`].
struct Join {
    /// The player sent something past the handshake.
    spoke: bool,
    /// The instance sent something back.
    answered: bool,
    failed: Option<Side>,
}

/// Notes how a join ended. One the instance cut short gets a line, even when the instance's own log has none, at
/// most one per instance and [`silence::WARNING_INTERVAL`]: its stream failed, or it sent nothing back to a player
/// who said something past the handshake. One the instance answered is counted for the next summary, also when the
/// player's connection ended with a reset, as a game closed mid-play ends it. A scanner (a bare handshake, then
/// nothing or a reset) gets a debug line. The player's address goes into debug lines only.
fn ended(shared: &Shared, handshake: &Handshake, instance: &str, client: SocketAddr, after: Duration, join: Join, copied: &std::io::Result<(u64, u64)>) {
    let abnormal = match copied {
        Ok((from_player, to_player)) => *from_player > 0 && *to_player == 0,
        Err(_) => match join.failed {
            Some(Side::Player) => join.spoke && !join.answered,
            Some(Side::Instance) | None => true,
        },
    };
    let host = &handshake.host;
    match (handshake.intent, copied) {
        // Server list pings come and go by the thousand.
        (Intent::Status, _) => {}
        (Intent::Login | Intent::Transfer, _) if abnormal => {
            if let Some(held) = shared.endings.allow(instance, Instant::now()) {
                let held = silence::held_back(held);
                match copied {
                    Ok((from_player, to_player)) => {
                        info!(%host, instance, from_player, to_player, "a player left after {after:?} without an answer{held}")
                    }
                    Err(error) => info!(%host, instance, side = ?join.failed, "a player left after {after:?}: {error}{held}"),
                }
            }
        }
        // A player the instance answered; a bare handshake (a scanner) is no player.
        (Intent::Login | Intent::Transfer, _) if join.answered => {
            shared.left.fetch_add(1, Ordering::Relaxed);
            match copied {
                Ok((from_player, to_player)) => debug!(%client, %host, instance, from_player, to_player, "a player left after {after:?}"),
                Err(error) => debug!(%client, %host, instance, "a player left after {after:?}: {error}"),
            }
        }
        (_, Ok((from_player, to_player))) => {
            debug!(%client, %host, instance, from_player, to_player, ?handshake.intent, "a connection ended after {after:?}")
        }
        (_, Err(error)) => debug!(%client, %host, instance, ?handshake.intent, "a connection ended after {after:?}: {error}"),
    }
}

/// One side of a player's connection, which says when its first bytes come and whether it failed first.
struct Noted<S> {
    inner: S,
    side: Side,
    first: watch::Sender<bool>,
    seen: bool,
    /// The side whose read or write failed first, shared by both sides of a join.
    failed: Arc<OnceLock<Side>>,
}

impl<S> Noted<S> {
    fn new(inner: S, side: Side, first: watch::Sender<bool>, failed: Arc<OnceLock<Side>>) -> Self {
        Self {
            inner,
            side,
            first,
            seen: false,
            failed,
        }
    }

    fn note<T>(&self, polled: Poll<std::io::Result<T>>) -> Poll<std::io::Result<T>> {
        if let Poll::Ready(Err(_)) = &polled {
            let _ = self.failed.set(self.side);
        }
        polled
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Noted<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.inner).poll_read(cx, buf);
        if !self.seen && buf.filled().len() > before {
            self.seen = true;
            self.first.send_replace(true);
        }
        self.note(polled)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Noted<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let polled = Pin::new(&mut self.inner).poll_write(cx, buf);
        self.note(polled)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let polled = Pin::new(&mut self.inner).poll_flush(cx);
        self.note(polled)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let polled = Pin::new(&mut self.inner).poll_shutdown(cx);
        self.note(polled)
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[std::io::IoSlice<'_>]) -> Poll<std::io::Result<usize>> {
        let polled = Pin::new(&mut self.inner).poll_write_vectored(cx, bufs);
        self.note(polled)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

/// Answers without an instance: "offline" in the server list, a disconnect message for a join. A player
/// gets as long for it as for the handshake, so a silent one holds nothing for good.
async fn refuse(stream: &mut TcpStream, handshake: &Handshake, message: &str) -> Result<()> {
    match handshake.intent {
        Intent::Status => {
            tokio::time::timeout(
                handshake::TIMEOUT,
                reply::answer_status(stream, reply::offline_status(handshake.protocol, message)),
            )
            .await
            .context("no status request in time")??;
            Ok(())
        }
        _ => refuse_join(stream, message).await,
    }
}

/// A login disconnect with `message`, then the end of the connection.
async fn refuse_join(stream: &mut TcpStream, message: &str) -> Result<()> {
    let answer = async {
        stream.write_all(&reply::login_disconnect(message)).await?;
        stream.shutdown().await
    };
    tokio::time::timeout(handshake::TIMEOUT, answer)
        .await
        .context("no room for the answer in time")??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(ready: bool) -> Option<Route> {
        serde_json::from_value(serde_json::json!({
            "network": "dev",
            "instances": [{
                "id": "ab".repeat(32),
                "labels": {},
                "online": true,
                "load": { "ready": ready, "players": 0, "maxPlayers": 0 },
                "addrs": [],
            }],
        }))
        .unwrap()
    }

    #[test]
    fn misses_make_room_once_stale() {
        let routes = Routes::default();
        let start = Instant::now();
        for n in 0..MAX_ROUTES {
            routes.put(&format!("n{n}.localhost"), None, start, start);
        }
        routes.put("full.localhost", None, start, start);
        assert!(routes.get("full.localhost").is_none(), "cached past the limit");
        routes.put("later.localhost", route(true), start + EMPTY_ROUTE_FRESH, start + EMPTY_ROUTE_FRESH);
        assert_eq!(routes.entries.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_later_answer_stays_and_is_forgotten_only_by_its_own_login() {
        let routes = Routes::default();
        let early = Instant::now();
        let late = early + Duration::from_millis(10);
        // A wake's answer to a later question, then a renewal's to an earlier one that came after it.
        routes.put("dev.localhost", route(true), late, late);
        routes.put("dev.localhost", route(false), early, late + Duration::from_millis(10));
        assert_eq!(
            routes.get("dev.localhost").map(|answer| (answer.asked, places(&answer.route))),
            Some((late, true))
        );
        // A login that read the earlier answer does not forget the later one.
        routes.forget("dev.localhost", early);
        assert!(routes.get("dev.localhost").is_some());
        routes.forget("dev.localhost", late);
        assert!(routes.get("dev.localhost").is_none());
    }

    #[test]
    fn an_answer_is_fresh_from_when_it_came() {
        let routes = Routes::default();
        // The directory took longer than an empty route stays fresh: the answer is fresh all the same once it came.
        let asked = Instant::now() - EMPTY_ROUTE_FRESH * 2;
        routes.put("dev.localhost", route(false), asked, Instant::now());
        let answer = routes.get("dev.localhost").unwrap();
        assert_eq!(answer.asked, asked);
        assert!(answer.answered.elapsed() < EMPTY_ROUTE_FRESH);
    }

    #[test]
    fn routes_in_use_stay_and_idle_ones_go() {
        let routes = Routes::default();
        let start = Instant::now();
        for n in 0..MAX_ROUTES {
            routes.put(&format!("n{n}.localhost"), route(true), start, start);
        }
        routes.put("new.localhost", route(true), start + ROUTE_IDLE / 2, start + ROUTE_IDLE / 2);
        assert!(routes.get("new.localhost").is_none(), "pushed out a route in use");
        assert_eq!(routes.entries.lock().unwrap().len(), MAX_ROUTES);
        routes.put("new.localhost", route(true), start + ROUTE_IDLE, start + ROUTE_IDLE);
        assert_eq!(routes.entries.lock().unwrap().len(), 1);
    }

    #[test]
    fn asks_only_about_hosts_under_its_domain() {
        let domain = "play.example";
        assert_eq!(target(domain, None, "lobby.play.example"), Some("lobby.play.example"));
        assert_eq!(target(domain, Some("dev"), "lobby.play.example"), Some("lobby.play.example"));
        // A hostname under its network's: a route of the network's, or a managed instance's own.
        assert_eq!(target(domain, None, "round-1.lobby.play.example"), Some("round-1.lobby.play.example"));
        assert_eq!(target(domain, Some("dev"), "main.dev.play.example"), Some("main.dev.play.example"));
        for host in [
            "random.example.com",
            "127.0.0.1",
            "a.b.c.play.example",
            "a..play.example",
            "-a.b.play.example",
            "a.-b.play.example",
            "play.example",
            "-x.play.example",
            "xplay.example",
        ] {
            assert_eq!(target(domain, None, host), None, "{host}");
            assert_eq!(target(domain, Some("dev"), host), Some("dev"), "{host}");
        }
    }
}
