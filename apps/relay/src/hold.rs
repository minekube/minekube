//! Holding a join while an instance starts: the route says `starting` and no instance takes players yet. The relay
//! keeps the player's connection in the login phase, buffers what the client sends (its Login Start), and every 10 s
//! asks it a Login Plugin Request on a channel no client knows. The client answers "not understood", and every packet
//! it reads restarts its 30 s read timeout, so it waits on "Logging in…" (1.13 and newer). Once an instance takes
//! players and the last query is answered, the relay opens the stream and passes on the buffered bytes: the instance
//! sees an ordinary login, and the player never joins again by hand.
//!
//! A held connection costs the relay a task and a few KiB, so only clients that keep answering are held, and only so
//! many per network, per address and in all.

use std::{
    collections::{BTreeMap, HashMap},
    net::IpAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Result, bail};
use bytes::{Bytes, BytesMut};
use connect_wire::{handshake, login, reply};
use minekube_connector::directory::{self, BoxFuture, Route};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::watch,
    time::Instant,
};

/// The channel of the queries that keep a held client waiting; no client knows it.
pub const CHANNEL: &str = "minekube:hold";
/// The most bytes a held client may send before an instance takes it: its Login Start, and what follows it.
pub const MAX_BUFFER: usize = 4096;
/// How long a held client may take to answer a query; a vanilla client answers at once.
pub const ANSWER_WITHIN: Duration = Duration::from_secs(5);
/// How many answers in a row must say a host is neither starting nor placing anyone before its holds end: one such
/// answer may come from an API that has not caught up with an instance it just woke.
pub const STOPPED_AFTER: u32 = 3;
/// The protocol of 1.13, the first whose clients answer a Login Plugin Request. Older ones are held without queries,
/// for at most [`UNASKED_DEADLINE`].
const PLUGIN_QUERIES: i32 = 393;
/// How long a client older than 1.13 is held: it gives up after its own 30 s read timeout anyway, and a connection
/// that only claims such a protocol must not sit silent until the deadline.
pub const UNASKED_DEADLINE: Duration = Duration::from_secs(30);

/// How the relay holds joins.
#[derive(Debug, Clone)]
pub struct Holding {
    /// How long a player is held before hearing to try again. By default 120 s: nearly twice the slowest start
    /// measured on Cloud Games, a new Paper 26.3 server on a new volume whose image is pulled first (about 65 s, 80 s
    /// with 2 cores a server), so a start on a busy node still lets its player in; and less than an instance's
    /// default `startWithin` (180 s), so the API never fails a start while its first player still waits.
    pub deadline: Duration,
    /// The most players held for one network at once.
    pub per_network: usize,
    /// The most joins held from one address at once, IPv6 counted by its /64. Players share addresses (carrier NAT,
    /// a LAN party, a Geyser proxy whose Bedrock players all come from one), so this stays well above one.
    pub per_client: usize,
    /// The most joins the relay holds at once.
    pub total: usize,
    /// How often a held client is asked a query, well within its 30 s read timeout.
    pub query_every: Duration,
    /// How often the route of a host with held players is asked again.
    pub poll_every: Duration,
}

impl Default for Holding {
    fn default() -> Self {
        Self {
            deadline: Duration::from_secs(120),
            per_network: 200,
            per_client: 8,
            total: 2000,
            query_every: Duration::from_secs(10),
            poll_every: Duration::from_millis(500),
        }
    }
}

/// Which limit of [`Holding`] a join would pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Full {
    Network,
    Client,
    Relay,
}

/// Looks up the route of one host again.
pub type Lookup = Arc<dyn Fn() -> BoxFuture<'static, Result<Option<Route>>> + Send + Sync>;

#[derive(Default)]
struct Counts {
    networks: HashMap<String, usize>,
    clients: HashMap<IpAddr, usize>,
    total: usize,
}

fn release<K: std::hash::Hash + Eq>(counts: &mut HashMap<K, usize>, key: &K) {
    if let Some(count) = counts.get_mut(key) {
        *count -= 1;
        if *count == 0 {
            counts.remove(key);
        }
    }
}

/// What a client's address counts as for [`Holding::per_client`]: an IPv4 address (also when mapped into IPv6) as
/// itself, an IPv6 address as its /64, the block one subscriber usually gets.
pub fn address_of(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => IpAddr::V6(std::net::Ipv6Addr::from_bits(v6.to_bits() & !u128::from(u64::MAX))),
        v4 => v4,
    }
}

/// The holds in progress: how many per network, per address and in all, and one poll of the route per host that
/// all its holds share, so a crowd waiting for one instance asks the API no more often than one player does.
pub struct Holds {
    pub config: Holding,
    counts: Mutex<Counts>,
    polls: Mutex<HashMap<String, Arc<watch::Sender<Option<Route>>>>>,
}

/// A held player's place in the counts, given back when dropped.
pub struct Turn<'a> {
    holds: &'a Holds,
    network: String,
    client: IpAddr,
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut counts = self.holds.counts.lock().expect("holds lock");
        release(&mut counts.networks, &self.network);
        release(&mut counts.clients, &self.client);
        counts.total -= 1;
    }
}

impl Holds {
    pub fn new(config: Holding) -> Self {
        Self {
            config,
            counts: Mutex::default(),
            polls: Mutex::default(),
        }
    }

    /// A place among the held players, unless the network, the address or the relay has as many as it may.
    pub fn enter(&self, network: &str, client: IpAddr) -> Result<Turn<'_>, Full> {
        let client = address_of(client);
        let mut counts = self.counts.lock().expect("holds lock");
        if counts.total >= self.config.total {
            return Err(Full::Relay);
        }
        if counts.networks.get(network).copied().unwrap_or(0) >= self.config.per_network {
            return Err(Full::Network);
        }
        if counts.clients.get(&client).copied().unwrap_or(0) >= self.config.per_client {
            return Err(Full::Client);
        }
        *counts.networks.entry(network.to_string()).or_default() += 1;
        *counts.clients.entry(client).or_default() += 1;
        counts.total += 1;
        Ok(Turn {
            holds: self,
            network: network.to_string(),
            client,
        })
    }

    /// The route of `host` as it changes, from the poll of that host, which starts with `route` if none runs. A poll
    /// ends once nobody watches it.
    pub fn watch(self: &Arc<Self>, host: &str, route: &Route, lookup: Lookup) -> watch::Receiver<Option<Route>> {
        let mut polls = self.polls.lock().expect("polls lock");
        match polls.get(host) {
            Some(poll) => poll.subscribe(),
            None => {
                let (sender, receiver) = watch::channel(Some(route.clone()));
                let sender = Arc::new(sender);
                polls.insert(host.to_string(), sender.clone());
                let entry = Entry {
                    holds: self.clone(),
                    host: host.to_string(),
                    sender,
                    removed: false,
                };
                tokio::spawn(poll(entry, lookup));
                receiver
            }
        }
    }
}

/// A poll's entry in [`Holds`], removed when the poll ends, also by a panic: a host whose poll is gone gets a new one.
struct Entry {
    holds: Arc<Holds>,
    host: String,
    sender: Arc<watch::Sender<Option<Route>>>,
    removed: bool,
}

impl Entry {
    fn remove(polls: &mut HashMap<String, Arc<watch::Sender<Option<Route>>>>, host: &str, sender: &Arc<watch::Sender<Option<Route>>>) {
        if polls.get(host).is_some_and(|current| Arc::ptr_eq(current, sender)) {
            polls.remove(host);
        }
    }
}

impl Drop for Entry {
    fn drop(&mut self) {
        if !self.removed {
            let mut polls = self.holds.polls.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            Self::remove(&mut polls, &self.host, &self.sender);
        }
    }
}

/// Whether a route still gives held players a reason to wait: it places someone, or something is starting.
fn hopeful(route: &Option<Route>) -> bool {
    route
        .as_ref()
        .is_some_and(|route| route.starting == Some(true) || !directory::candidates(&route.instances).is_empty())
}

async fn poll(mut entry: Entry, lookup: Lookup) {
    // Answers in a row that gave no reason to wait; only [`STOPPED_AFTER`] of them end the holds.
    let mut hopeless = 0;
    loop {
        tokio::time::sleep(entry.holds.config.poll_every).await;
        {
            // Under the lock a new hold subscribes in: once nobody watches, nobody can start to.
            let mut polls = entry.holds.polls.lock().expect("polls lock");
            if entry.sender.receiver_count() == 0 {
                Entry::remove(&mut polls, &entry.host, &entry.sender);
                entry.removed = true;
                return;
            }
        }
        // A failed lookup keeps the last answer: the players wait on, until their deadline.
        let Ok(route) = lookup().await else { continue };
        if hopeful(&route) {
            hopeless = 0;
        } else {
            hopeless += 1;
            if hopeless < STOPPED_AFTER {
                continue;
            }
        }
        entry.sender.send_if_modified(|current| {
            let changed = *current != route;
            *current = route;
            changed
        });
    }
}

/// A held client's login so far: what it sent and what is read of the next frame.
pub struct Login {
    reader: login::Reader,
    buffered: BytesMut,
}

/// Reads a client's first login packet, its Login Start, within [`handshake::TIMEOUT`], before it is counted among
/// the held: a connection that says nothing more holds nothing. `None` when the client left or was too slow.
pub async fn login_start(stream: &mut (impl AsyncRead + Unpin)) -> Result<Option<Login>> {
    let mut reader = login::Reader::new(MAX_BUFFER);
    let Ok(frame) = tokio::time::timeout(handshake::TIMEOUT, reader.frame(stream)).await else {
        return Ok(None);
    };
    match frame {
        Ok(Some(frame)) => {
            let buffered = BytesMut::from(frame.raw.as_ref());
            reader.limit(MAX_BUFFER - buffered.len());
            Ok(Some(Login { reader, buffered }))
        }
        Ok(None) | Err(login::Error::Io(_)) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// How a hold ended.
#[derive(Debug)]
pub enum Held {
    /// An instance takes players. `replay` is what the client sent while held, to pass on before anything else.
    Ready { route: Route, replay: Bytes },
    /// Nothing took the player within [`Holding::deadline`].
    Deadline,
    /// The route no longer says starting and places nobody (`None`: the host leads nowhere now).
    Stopped(Option<Route>),
    /// The client left a query unanswered for [`ANSWER_WITHIN`].
    Unanswered,
    /// The poll of the route ended without an answer for this hold.
    Failed,
    /// The player left.
    Left,
}

/// Holds a player who has sent their Login Start ([`login_start`]) until the route in `routes` places someone, as
/// the module says.
pub async fn hold(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    login: Login,
    protocol: i32,
    mut routes: watch::Receiver<Option<Route>>,
    config: &Holding,
) -> Result<Held> {
    let started = Instant::now();
    let Login { mut reader, mut buffered } = login;
    // Queries asked and not answered yet, with when they were asked. A late answer must never reach the instance,
    // which asked nothing.
    let mut unanswered = BTreeMap::new();
    let mut next_message = 0;
    let mut queries = tokio::time::interval_at(started + config.query_every, config.query_every);
    let ask = protocol >= PLUGIN_QUERIES;
    let deadline = started + if ask { config.deadline } else { config.deadline.min(UNASKED_DEADLINE) };
    let mut ready: Option<Route> = None;
    // The route as it is now counts too, not only what changes after: a hold that joins a poll that found an instance
    // already goes on at once.
    routes.mark_changed();
    loop {
        if let Some(route) = &ready
            && unanswered.is_empty()
        {
            let mut replay = buffered;
            replay.extend_from_slice(&reader.into_remaining());
            return Ok(Held::Ready {
                route: route.clone(),
                replay: replay.freeze(),
            });
        }
        let overdue = unanswered.values().min().map(|asked: &Instant| *asked + ANSWER_WITHIN);
        // Once an instance takes players only the last answer is waited for.
        let until = match (&ready, overdue) {
            (Some(_), Some(overdue)) => overdue,
            (_, overdue) => overdue.map_or(deadline, |overdue| overdue.min(deadline)),
        };
        tokio::select! {
            frame = reader.frame(stream) => match frame {
                Ok(None) | Err(login::Error::Io(_)) => return Ok(Held::Left),
                Ok(Some(frame)) => {
                    if let Some(message) = frame.plugin_response()
                        && unanswered.remove(&message).is_some()
                    {
                        continue;
                    }
                    buffered.extend_from_slice(&frame.raw);
                    // What the reader holds counts too: frames kept and what follows them stay within MAX_BUFFER.
                    reader.limit(MAX_BUFFER.saturating_sub(buffered.len()));
                }
                Err(login::Error::TooLarge) => bail!("a held client sent more than {MAX_BUFFER} bytes"),
                Err(error) => return Err(error.into()),
            },
            _ = queries.tick(), if ask && ready.is_none() => {
                next_message += 1;
                stream.write_all(&reply::login_plugin_request(next_message, CHANNEL)).await?;
                unanswered.insert(next_message, Instant::now());
            }
            changed = routes.changed(), if ready.is_none() => {
                if changed.is_err() {
                    return Ok(Held::Failed);
                }
                let route = routes.borrow_and_update().clone();
                match route {
                    Some(route) if !directory::candidates(&route.instances).is_empty() => ready = Some(route),
                    Some(route) if route.starting == Some(true) => {}
                    other => return Ok(Held::Stopped(other)),
                }
            }
            () = tokio::time::sleep_until(until) => {
                if overdue.is_some_and(|overdue| overdue <= Instant::now()) {
                    return Ok(Held::Unanswered);
                }
                return Ok(Held::Deadline);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use connect_wire::varint;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::AsyncReadExt;

    fn route(ready: bool, starting: bool) -> Route {
        serde_json::from_value(serde_json::json!({
            "network": "dev",
            "instances": [{
                "id": "ab".repeat(32),
                "labels": {},
                "online": ready,
                "load": { "ready": ready, "players": 0, "maxPlayers": 0 },
                "addrs": [],
            }],
            "starting": starting,
        }))
        .unwrap()
    }

    fn frame(id: i32, body: &[u8]) -> Vec<u8> {
        let mut payload = Vec::new();
        varint::put(&mut payload, id);
        payload.extend_from_slice(body);
        let mut frame = Vec::new();
        varint::put(&mut frame, payload.len() as i32);
        frame.extend(payload);
        frame
    }

    fn start() -> Vec<u8> {
        frame(0, b"\x05Steve")
    }

    /// Reads one frame and returns its id and body.
    async fn read_frame(stream: &mut (impl AsyncRead + Unpin)) -> (i32, Vec<u8>) {
        let mut reader = login::Reader::new(1024);
        let frame = reader.frame(stream).await.unwrap().unwrap();
        (frame.id, frame.body().to_vec())
    }

    fn quick() -> Holding {
        Holding {
            deadline: Duration::from_secs(60),
            per_network: 2,
            per_client: 2,
            total: 3,
            query_every: Duration::from_secs(10),
            poll_every: Duration::from_millis(500),
        }
    }

    /// A client connection that has sent its Login Start, and the relay's side with the Login Start read.
    async fn started() -> (tokio::io::DuplexStream, tokio::io::DuplexStream, Login) {
        let (mut client, mut relay) = tokio::io::duplex(16 << 10);
        client.write_all(&start()).await.unwrap();
        let login = login_start(&mut relay).await.unwrap().unwrap();
        (client, relay, login)
    }

    #[test]
    fn counts_holds_per_network_address_and_relay() {
        let holds = Holds::new(quick());
        let [one, two, three] = ["192.0.2.1", "192.0.2.2", "192.0.2.3"].map(|ip| ip.parse::<IpAddr>().unwrap());
        let first = holds.enter("dev", one).unwrap();
        let _second = holds.enter("dev", one).unwrap();
        assert_eq!(holds.enter("dev", two).err(), Some(Full::Network));
        assert_eq!(holds.enter("other", one).err(), Some(Full::Client));
        let _third = holds.enter("other", two).unwrap();
        assert_eq!(holds.enter("third", three).err(), Some(Full::Relay));
        drop(first);
        assert!(holds.enter("dev", one).is_ok());
    }

    #[test]
    fn counts_ipv6_by_its_64() {
        let holds = Holds::new(quick());
        let ip = |text: &str| text.parse::<IpAddr>().unwrap();
        let _first = holds.enter("dev", ip("2001:db8:1:2::1")).unwrap();
        let _second = holds.enter("dev", ip("2001:db8:1:2:ffff::9")).unwrap();
        assert_eq!(holds.enter("other", ip("2001:db8:1:2::77")).err(), Some(Full::Client));
        assert!(holds.enter("other", ip("2001:db8:1:3::1")).is_ok());
        assert_eq!(address_of(ip("::ffff:192.0.2.7")), ip("192.0.2.7"));
        assert_eq!(address_of(ip("192.0.2.7")), ip("192.0.2.7"));
    }

    #[tokio::test(start_paused = true)]
    async fn holds_a_login_start_of_the_whole_buffer() {
        let (mut client, mut relay) = tokio::io::duplex(16 << 10);
        // A Login Start of exactly MAX_BUFFER bytes, length prefix included.
        let start = frame(0, &vec![7; MAX_BUFFER - 3]);
        assert_eq!(start.len(), MAX_BUFFER);
        client.write_all(&start).await.unwrap();
        let login = login_start(&mut relay).await.unwrap().unwrap();
        let (routes, watching) = watch::channel(Some(route(false, true)));
        let held = tokio::spawn(async move { hold(&mut relay, login, 340, watching, &quick()).await });
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!held.is_finished(), "refused a Login Start that fits");
        routes.send_replace(Some(route(true, false)));
        let Held::Ready { replay, .. } = held.await.unwrap().unwrap() else {
            panic!("not ready")
        };
        assert_eq!(replay.as_ref(), start.as_slice());
    }

    #[tokio::test(start_paused = true)]
    async fn waits_for_a_login_start_only_so_long() {
        let (_client, mut relay) = tokio::io::duplex(4096);
        let waited = Instant::now();
        assert!(login_start(&mut relay).await.unwrap().is_none());
        assert_eq!(waited.elapsed(), handshake::TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_a_client_waiting_then_passes_on_what_it_sent() {
        let (mut client, mut relay, login) = started().await;
        let (routes, watching) = watch::channel(Some(route(false, true)));
        let held = tokio::spawn(async move { hold(&mut relay, login, 775, watching, &quick()).await });
        // A query every 10 s, which the client answers "not understood" with the same message id.
        for message in 1..=3 {
            let (id, body) = read_frame(&mut client).await;
            assert_eq!(id, 4);
            let mut body = body.as_slice();
            assert_eq!(varint::get(&mut body), Some(message));
            assert_eq!(varint::get_bytes(&mut body, 64).unwrap(), CHANNEL.as_bytes());
            client.write_all(&frame(login::PLUGIN_RESPONSE, &[message as u8, 0])).await.unwrap();
        }
        // The instance takes players while the fourth query waits for its answer: the hold waits for it.
        let (id, _) = read_frame(&mut client).await;
        assert_eq!(id, 4);
        routes.send_replace(Some(route(true, false)));
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!held.is_finished(), "replayed before the last answer");
        client.write_all(&frame(login::PLUGIN_RESPONSE, &[4, 0])).await.unwrap();
        let Held::Ready { route, replay } = held.await.unwrap().unwrap() else {
            panic!("not ready")
        };
        assert_eq!(directory::candidates(&route.instances).len(), 1);
        assert_eq!(replay.as_ref(), start().as_slice(), "only the Login Start goes on");
    }

    #[tokio::test(start_paused = true)]
    async fn drops_a_client_that_stops_answering() {
        let (mut client, mut relay, login) = started().await;
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        let held = tokio::spawn(async move { hold(&mut relay, login, 775, watching, &quick()).await });
        let (id, _) = read_frame(&mut client).await;
        assert_eq!(id, 4);
        let asked = Instant::now();
        assert!(matches!(held.await.unwrap().unwrap(), Held::Unanswered));
        assert_eq!(asked.elapsed(), ANSWER_WITHIN);
    }

    #[tokio::test(start_paused = true)]
    async fn drops_a_client_that_does_not_answer_its_last_query_once_ready() {
        let (mut client, mut relay, login) = started().await;
        let (routes, watching) = watch::channel(Some(route(false, true)));
        let held = tokio::spawn(async move { hold(&mut relay, login, 775, watching, &quick()).await });
        read_frame(&mut client).await;
        routes.send_replace(Some(route(true, false)));
        assert!(matches!(held.await.unwrap().unwrap(), Held::Unanswered));
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_at_the_deadline_and_when_the_start_is_off() {
        // A client that answers every query waits until the deadline.
        let (mut client, mut relay, login) = started().await;
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        tokio::spawn(async move {
            let mut reader = login::Reader::new(1024);
            while let Ok(Some(query)) = reader.frame(&mut client).await {
                let message = varint::get(&mut query.body()).unwrap();
                client.write_all(&frame(login::PLUGIN_RESPONSE, &[message as u8, 0])).await.unwrap();
            }
        });
        let begun = Instant::now();
        assert!(matches!(hold(&mut relay, login, 775, watching, &quick()).await.unwrap(), Held::Deadline));
        assert_eq!(begun.elapsed().as_secs(), 60);

        // A client older than 1.13 is asked nothing, so it gets no more than its own 30 s.
        let (_client, mut relay, login) = started().await;
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        let begun = Instant::now();
        assert!(matches!(hold(&mut relay, login, 340, watching, &quick()).await.unwrap(), Held::Deadline));
        assert_eq!(begun.elapsed(), UNASKED_DEADLINE);

        let (_client, mut relay, login) = started().await;
        let (routes, watching) = watch::channel(Some(route(false, true)));
        routes.send_replace(Some(route(false, false)));
        assert!(matches!(
            hold(&mut relay, login, 775, watching, &quick()).await.unwrap(),
            Held::Stopped(Some(_))
        ));

        let (_client, mut relay, login) = started().await;
        let (routes, watching) = watch::channel(Some(route(false, true)));
        drop(routes);
        assert!(matches!(hold(&mut relay, login, 775, watching, &quick()).await.unwrap(), Held::Failed));
    }

    #[tokio::test(start_paused = true)]
    async fn ends_when_the_player_leaves_or_says_too_much() {
        let (client, mut relay, login) = started().await;
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        drop(client);
        assert!(matches!(hold(&mut relay, login, 775, watching, &quick()).await.unwrap(), Held::Left));

        // Frames kept and a frame begun count together: a whole frame and a partial one past 4 KiB are too much.
        let (mut client, mut relay, login) = started().await;
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        client.write_all(&frame(0, &[0; 2000])).await.unwrap();
        client.write_all(&frame(0, &[0; 3000])[..2100]).await.unwrap();
        assert!(hold(&mut relay, login, 775, watching, &quick()).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn asks_no_queries_of_clients_older_than_1_13() {
        let (mut client, mut relay, login) = started().await;
        let (routes, watching) = watch::channel(Some(route(false, true)));
        let held = tokio::spawn(async move { hold(&mut relay, login, 340, watching, &quick()).await });
        tokio::time::sleep(Duration::from_secs(25)).await;
        routes.send_replace(Some(route(true, false)));
        assert!(matches!(held.await.unwrap().unwrap(), Held::Ready { .. }));
        let mut sent = Vec::new();
        client.read_buf(&mut sent).await.unwrap_or_default();
        assert!(sent.is_empty(), "{sent:?}");
    }

    fn counting(lookups: &Arc<AtomicUsize>, answers: Vec<Option<Route>>) -> Lookup {
        let lookups = lookups.clone();
        Arc::new(move || {
            let n = lookups.fetch_add(1, Ordering::SeqCst);
            let route = answers[n.min(answers.len() - 1)].clone();
            Box::pin(async move { Ok(route) })
        })
    }

    #[tokio::test(start_paused = true)]
    async fn shares_one_poll_per_host_and_ends_it_without_watchers() {
        let holds = Arc::new(Holds::new(quick()));
        let lookups = Arc::new(AtomicUsize::new(0));
        let lookup = counting(&lookups, vec![Some(route(true, false))]);
        let starting = route(false, true);
        let mut first = holds.watch("dev.localhost", &starting, lookup.clone());
        let mut second = holds.watch("dev.localhost", &starting, lookup.clone());
        first.changed().await.unwrap();
        assert_eq!(lookups.load(Ordering::SeqCst), 1);
        assert!(second.has_changed().unwrap());
        second.borrow_and_update();
        drop((first, second));
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(holds.polls.lock().unwrap().is_empty());
        let polled = lookups.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(lookups.load(Ordering::SeqCst), polled, "polled without watchers");
    }

    #[tokio::test(start_paused = true)]
    async fn a_hold_joining_a_ready_poll_goes_on_at_once() {
        let holds = Arc::new(Holds::new(quick()));
        let lookups = Arc::new(AtomicUsize::new(0));
        let lookup = counting(&lookups, vec![Some(route(true, false))]);
        let starting = route(false, true);
        let mut first = holds.watch("dev.localhost", &starting, lookup.clone());
        first.changed().await.unwrap();
        // The poll has published the ready route; a hold that starts now must not wait for another change.
        let (mut client, mut relay, login) = started().await;
        let watching = holds.watch("dev.localhost", &starting, lookup);
        let held = tokio::time::timeout(Duration::from_secs(1), hold(&mut relay, login, 775, watching, &quick())).await;
        assert!(matches!(held, Ok(Ok(Held::Ready { .. }))), "{held:?}");
        let mut sent = Vec::new();
        drop(relay);
        client.read_to_end(&mut sent).await.unwrap();
        assert!(sent.is_empty(), "asked a query: {sent:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn ends_holds_only_after_answers_in_a_row_say_nothing_starts() {
        let holds = Arc::new(Holds::new(quick()));
        let lookups = Arc::new(AtomicUsize::new(0));
        let off = Some(route(false, false));
        let on = Some(route(false, true));
        // Two answers without `starting`, one with, then only without: the third in a row ends the holds.
        let lookup = counting(&lookups, vec![off.clone(), off.clone(), on, off.clone(), off.clone(), off]);
        let mut watching = holds.watch("dev.localhost", &route(false, true), lookup);
        watching.changed().await.unwrap();
        assert_eq!(lookups.load(Ordering::SeqCst), 6);
        assert_eq!(watching.borrow().as_ref().unwrap().starting, Some(false));
    }

    #[tokio::test(start_paused = true)]
    async fn a_poll_that_panics_leaves_the_map_and_its_holds() {
        let holds = Arc::new(Holds::new(quick()));
        let lookup: Lookup = Arc::new(|| -> BoxFuture<'static, Result<Option<Route>>> { panic!("the lookup broke") });
        let (_client, mut relay, login) = started().await;
        let watching = holds.watch("dev.localhost", &route(false, true), lookup);
        assert!(matches!(hold(&mut relay, login, 775, watching, &quick()).await.unwrap(), Held::Failed));
        assert!(holds.polls.lock().unwrap().is_empty());
    }
}
