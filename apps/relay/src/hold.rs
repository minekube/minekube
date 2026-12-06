//! Holding a join while an instance starts: the route says `starting` and no instance takes players yet. The relay
//! keeps the player's connection in the login phase, buffers what the client sends (its Login Start), and every 10 s
//! asks it a Login Plugin Request on a channel no client knows. The client answers "not understood", and every packet
//! it reads restarts its 30 s read timeout, so it waits on "Logging in…" (1.13 and newer). Once an instance takes
//! players and the last query is answered, the relay opens the stream and passes on the buffered bytes: the instance
//! sees an ordinary login, and the player never joins again by hand.

use std::{
    collections::{BTreeSet, HashMap},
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
/// The most bytes a held client may send before an instance takes it: its Login Start, and the frame being read.
pub const MAX_BUFFER: usize = 4096;
/// The protocol of 1.13, the first whose clients answer a Login Plugin Request. Older ones are held without queries,
/// as long as their own 30 s allow.
const PLUGIN_QUERIES: i32 = 393;

/// How the relay holds joins.
#[derive(Debug, Clone)]
pub struct Holding {
    /// How long a player is held before hearing to try again.
    pub deadline: Duration,
    /// The most players held for one network at once; more hear to try again.
    pub per_network: usize,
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
            query_every: Duration::from_secs(10),
            poll_every: Duration::from_millis(500),
        }
    }
}

/// Looks up the route of one host again.
pub type Lookup = Arc<dyn Fn() -> BoxFuture<'static, Result<Option<Route>>> + Send + Sync>;

/// The holds in progress: how many per network, and one poll of the route per host that all its holds share, so a
/// crowd waiting for one instance asks the API no more often than one player does.
pub struct Holds {
    pub config: Holding,
    waiting: Mutex<HashMap<String, usize>>,
    polls: Mutex<HashMap<String, Arc<watch::Sender<Option<Route>>>>>,
}

/// A held player's place in its network's count, given back when dropped.
pub struct Turn<'a> {
    holds: &'a Holds,
    network: String,
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut waiting = self.holds.waiting.lock().expect("holds lock");
        if let Some(count) = waiting.get_mut(&self.network) {
            *count -= 1;
            if *count == 0 {
                waiting.remove(&self.network);
            }
        }
    }
}

impl Holds {
    pub fn new(config: Holding) -> Self {
        Self {
            config,
            waiting: Mutex::default(),
            polls: Mutex::default(),
        }
    }

    /// A place among the players held for `network`, or `None` when it has [`Holding::per_network`] already.
    pub fn enter(&self, network: &str) -> Option<Turn<'_>> {
        let mut waiting = self.waiting.lock().expect("holds lock");
        let count = waiting.entry(network.to_string()).or_default();
        if *count >= self.config.per_network {
            return None;
        }
        *count += 1;
        Some(Turn {
            holds: self,
            network: network.to_string(),
        })
    }

    /// The route of `host` as it changes, from the poll of that host, which starts with `route` if none runs. A poll
    /// ends once nobody watches it.
    pub fn watch(self: &Arc<Self>, host: &str, route: &Route, lookup: Lookup) -> watch::Receiver<Option<Route>> {
        let mut polls = self.polls.lock().expect("polls lock");
        if let Some(poll) = polls.get(host) {
            return poll.subscribe();
        }
        let (sender, receiver) = watch::channel(Some(route.clone()));
        let sender = Arc::new(sender);
        polls.insert(host.to_string(), sender.clone());
        tokio::spawn(poll(self.clone(), host.to_string(), sender, lookup));
        receiver
    }
}

async fn poll(holds: Arc<Holds>, host: String, sender: Arc<watch::Sender<Option<Route>>>, lookup: Lookup) {
    loop {
        tokio::time::sleep(holds.config.poll_every).await;
        {
            // Under the lock a new hold subscribes in: once nobody watches, nobody can start to.
            let mut polls = holds.polls.lock().expect("polls lock");
            if sender.receiver_count() == 0 {
                if polls.get(&host).is_some_and(|current| Arc::ptr_eq(current, &sender)) {
                    polls.remove(&host);
                }
                return;
            }
        }
        // A failed lookup keeps the last answer: the players wait on, until their deadline.
        if let Ok(route) = lookup().await {
            sender.send_if_modified(|current| {
                let changed = *current != route;
                *current = route;
                changed
            });
        }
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
    /// The player left.
    Left,
}

/// Holds a player who has sent their handshake until the route in `routes` places someone, as the module says.
pub async fn hold(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    protocol: i32,
    mut routes: watch::Receiver<Option<Route>>,
    config: &Holding,
) -> Result<Held> {
    let started = Instant::now();
    let mut reader = login::Reader::new(MAX_BUFFER);
    let mut buffered = BytesMut::new();
    // Queries asked and not answered yet. A late answer must never reach the instance, which asked nothing.
    let mut unanswered = BTreeSet::new();
    let mut next_message = 0;
    let mut queries = tokio::time::interval_at(started + config.query_every, config.query_every);
    let ask = protocol >= PLUGIN_QUERIES;
    let mut ready: Option<(Route, Instant)> = None;
    loop {
        if let Some((route, _)) = &ready
            && unanswered.is_empty()
        {
            let mut replay = buffered;
            replay.extend_from_slice(&reader.into_remaining());
            return Ok(Held::Ready {
                route: route.clone(),
                replay: replay.freeze(),
            });
        }
        // Once an instance takes players, the client gets as long to answer the last query as for its handshake.
        let until = ready.as_ref().map_or(started + config.deadline, |(_, at)| *at + handshake::TIMEOUT);
        tokio::select! {
            frame = reader.frame(stream) => match frame {
                Ok(None) => return Ok(Held::Left),
                Ok(Some(frame)) => {
                    if let Some(message) = frame.plugin_response()
                        && unanswered.remove(&message)
                    {
                        continue;
                    }
                    if buffered.len() + frame.raw.len() > MAX_BUFFER {
                        bail!("a held client sent more than {MAX_BUFFER} bytes");
                    }
                    buffered.extend_from_slice(&frame.raw);
                }
                Err(login::Error::Io(_)) => return Ok(Held::Left),
                Err(error) => return Err(error.into()),
            },
            _ = queries.tick(), if ask && ready.is_none() => {
                next_message += 1;
                stream.write_all(&reply::login_plugin_request(next_message, CHANNEL)).await?;
                unanswered.insert(next_message);
            }
            changed = routes.changed(), if ready.is_none() => {
                // The poll ends only without watchers; if it ended otherwise, the hold goes on to its deadline.
                if changed.is_err() {
                    tokio::time::sleep_until(started + config.deadline).await;
                    return Ok(Held::Deadline);
                }
                let route = routes.borrow_and_update().clone();
                match route {
                    Some(route) if !directory::candidates(&route.instances).is_empty() => ready = Some((route, Instant::now())),
                    Some(route) if route.starting == Some(true) => {}
                    other => return Ok(Held::Stopped(other)),
                }
            }
            () = tokio::time::sleep_until(until) => {
                if ready.is_some() {
                    bail!("a held client did not answer its last query");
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
            query_every: Duration::from_secs(10),
            poll_every: Duration::from_millis(500),
        }
    }

    #[test]
    fn counts_holds_per_network() {
        let holds = Holds::new(quick());
        let first = holds.enter("dev");
        let second = holds.enter("dev");
        assert!(first.is_some() && second.is_some());
        assert!(holds.enter("dev").is_none());
        assert!(holds.enter("other").is_some());
        drop(first);
        assert!(holds.enter("dev").is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_a_client_waiting_then_passes_on_what_it_sent() {
        let (mut client, mut relay) = tokio::io::duplex(4096);
        let (routes, watching) = watch::channel(Some(route(false, true)));
        let start = frame(0, b"\x05Steve");
        client.write_all(&start).await.unwrap();
        let held = tokio::spawn(async move { hold(&mut relay, 775, watching, &quick()).await });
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
        assert_eq!(replay.as_ref(), start.as_slice(), "only the Login Start goes on");
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_at_the_deadline_and_when_the_start_is_off() {
        let (_client, mut relay) = tokio::io::duplex(4096);
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        let started = Instant::now();
        assert!(matches!(hold(&mut relay, 775, watching, &quick()).await.unwrap(), Held::Deadline));
        assert_eq!(started.elapsed().as_secs(), 60);

        let (_client, mut relay) = tokio::io::duplex(4096);
        let (routes, watching) = watch::channel(Some(route(false, true)));
        routes.send_replace(Some(route(false, false)));
        assert!(matches!(hold(&mut relay, 775, watching, &quick()).await.unwrap(), Held::Stopped(Some(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn ends_when_the_player_leaves_or_says_too_much() {
        let (client, mut relay) = tokio::io::duplex(4096);
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        drop(client);
        assert!(matches!(hold(&mut relay, 775, watching, &quick()).await.unwrap(), Held::Left));

        let (mut client, mut relay) = tokio::io::duplex(16 << 10);
        let (_routes, watching) = watch::channel(Some(route(false, true)));
        for _ in 0..3 {
            client.write_all(&frame(0, &[0; 2000])).await.unwrap();
        }
        assert!(hold(&mut relay, 775, watching, &quick()).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn asks_no_queries_of_clients_older_than_1_13() {
        let (mut client, mut relay) = tokio::io::duplex(4096);
        let (routes, watching) = watch::channel(Some(route(false, true)));
        let held = tokio::spawn(async move { hold(&mut relay, 340, watching, &quick()).await });
        tokio::time::sleep(Duration::from_secs(25)).await;
        routes.send_replace(Some(route(true, false)));
        assert!(matches!(held.await.unwrap().unwrap(), Held::Ready { .. }));
        let mut sent = Vec::new();
        client.read_buf(&mut sent).await.unwrap_or_default();
        assert!(sent.is_empty(), "{sent:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn shares_one_poll_per_host_and_ends_it_without_watchers() {
        let holds = Arc::new(Holds::new(quick()));
        let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = lookups.clone();
        let lookup: Lookup = Arc::new(move || {
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Ok(Some(route(true, false))) })
        });
        let starting = route(false, true);
        let mut first = holds.watch("dev.localhost", &starting, lookup.clone());
        let second = holds.watch("dev.localhost", &starting, lookup.clone());
        first.changed().await.unwrap();
        assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(second.has_changed().unwrap());
        drop((first, second));
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(holds.polls.lock().unwrap().is_empty());
        let polled = lookups.load(std::sync::atomic::Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), polled, "polled without watchers");
    }
}
