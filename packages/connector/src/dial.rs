//! Streams to other endpoints: one QUIC connection per peer, reused for every player, one stream each.

use std::{
    collections::{BTreeSet, HashMap},
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use anyhow::{Context, Result, anyhow};
use connect_wire::{ALPN_PLAY, preamble::Preamble};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use iroh::{
    Endpoint, EndpointAddr, EndpointId,
    endpoint::{Connection, RecvStream, SendStream},
};

/// How long opening a stream to a peer may take, connecting included, before the caller gives up on it.
pub const OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// How long a connection to a peer may take before it is given up: longer than a player waits ([`OPEN_TIMEOUT`]),
/// as a slow connection still serves the players after them.
pub const DIAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// A connection being made, shared by every player waiting for the peer. It runs as a task of its own, so a player
/// who stops waiting leaves it running, and the connection is kept for the next player once it is made.
type Dial = Shared<BoxFuture<'static, Result<Connection, Arc<anyhow::Error>>>>;

/// What the pool has for one peer, with the direct addresses it was dialed at.
#[derive(Default)]
enum State {
    #[default]
    None,
    Dialing {
        addrs: BTreeSet<SocketAddr>,
        /// Which dial this is, so one that a newer dial replaced does not overwrite it.
        number: u64,
        dial: Dial,
    },
    Open {
        addrs: BTreeSet<SocketAddr>,
        connection: Connection,
    },
}

type Slot = Arc<std::sync::Mutex<State>>;

/// Open connections by peer. Each peer has its own slot, so dialing one does not hold up the others.
#[derive(Debug, Clone)]
pub struct Pool {
    endpoint: Endpoint,
    peers: Arc<std::sync::Mutex<HashMap<EndpointId, Slot>>>,
    dials: Arc<AtomicU64>,
}

impl std::fmt::Debug for State {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            State::None => f.write_str("None"),
            State::Dialing { addrs, number, .. } => f.debug_struct("Dialing").field("addrs", addrs).field("number", number).finish(),
            State::Open { addrs, .. } => f.debug_struct("Open").field("addrs", addrs).finish(),
        }
    }
}

impl Pool {
    pub fn new(endpoint: Endpoint) -> Self {
        Self {
            endpoint,
            peers: Default::default(),
            dials: Default::default(),
        }
    }

    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    /// The connection to `addr`: the open one, the one being made, or a new one. `stale` names a connection a stream
    /// just failed on, which is made anew only if the slot still holds it, so a retry keeps a connection someone
    /// else made meanwhile.
    async fn connection(&self, addr: &EndpointAddr, stale: Option<usize>) -> Result<Connection> {
        let slot = self.peers.lock().expect("pool lock").entry(addr.id).or_default().clone();
        // A peer under new direct addresses is a restarted process (or one on a new network): its old
        // connection may be dead without knowing it yet, so new players get a new one. Players on the old
        // connection stay on it for as long as it lives.
        let addrs: BTreeSet<_> = addr.ip_addrs().copied().collect();
        let (number, dial) = {
            let mut state = slot.lock().expect("slot lock");
            match &*state {
                State::Open { addrs: dialed, connection }
                    if *dialed == addrs && connection.close_reason().is_none() && Some(connection.stable_id()) != stale =>
                {
                    return Ok(connection.clone());
                }
                // A connection on its way is a fresh one too, unless its dial already ended without one.
                State::Dialing { addrs: dialed, number, dial } if *dialed == addrs && !matches!(dial.peek(), Some(Err(_))) => (*number, dial.clone()),
                _ => {
                    let number = self.dials.fetch_add(1, Ordering::Relaxed);
                    let dial = self.dial(slot.clone(), addr.clone(), number);
                    *state = State::Dialing {
                        addrs,
                        number,
                        dial: dial.clone(),
                    };
                    (number, dial)
                }
            }
        };
        dial.await.map_err(|error| {
            // A dial settles its slot itself, unless its task panicked or was cancelled: then the slot would
            // stay dialing with this failure for every later player, so the next one dials anew.
            let mut state = slot.lock().expect("slot lock");
            if matches!(&*state, State::Dialing { number: current, .. } if *current == number) {
                *state = State::None;
            }
            anyhow!("{error:#}")
        })
    }

    /// Connects to `addr` in a task of its own and puts the connection into `slot` once it is made.
    fn dial(&self, slot: Slot, addr: EndpointAddr, number: u64) -> Dial {
        let endpoint = self.endpoint.clone();
        let task = tokio::spawn(async move {
            let peer = addr.id.fmt_short();
            let addrs: BTreeSet<_> = addr.ip_addrs().copied().collect();
            let connected = match tokio::time::timeout(DIAL_TIMEOUT, endpoint.connect(addr, ALPN_PLAY)).await {
                Ok(connected) => connected.with_context(|| format!("connecting to {peer}")),
                Err(_) => Err(anyhow!("connecting to {peer} took longer than {DIAL_TIMEOUT:?}")),
            };
            let mut state = slot.lock().expect("slot lock");
            if matches!(&*state, State::Dialing { number: current, .. } if *current == number) {
                *state = match &connected {
                    Ok(connection) => State::Open {
                        addrs,
                        connection: connection.clone(),
                    },
                    Err(_) => State::None,
                };
            }
            connected.map_err(Arc::new)
        });
        async move { task.await.unwrap_or_else(|error| Err(Arc::new(anyhow!("dialing ended: {error}")))) }
            .boxed()
            .shared()
    }

    /// Opens a player stream to `addr` and writes `preamble` on it, reusing the connection to that
    /// peer if it has one, and connecting anew once if that connection turns out to be gone.
    pub async fn open(&self, addr: &EndpointAddr, preamble: &Preamble) -> Result<(SendStream, RecvStream)> {
        let encoded = preamble.encode();
        let mut last = None;
        let mut stale = None;
        for _ in 0..2 {
            let connection = match self.connection(addr, stale).await {
                Ok(connection) => connection,
                Err(error) => {
                    last = Some(error);
                    continue;
                }
            };
            match connection.open_bi().await {
                Ok((mut send, recv)) => {
                    send.write_all(&encoded).await.context("writing the preamble")?;
                    return Ok((send, recv));
                }
                Err(error) => {
                    stale = Some(connection.stable_id());
                    last = Some(anyhow::Error::from(error).context("opening a stream"));
                }
            }
        }
        Err(last.expect("tried at least once"))
    }

    /// Whether the last connection to `id` is known to be closed: the peer closed it, as a server that stops does,
    /// or it broke. A peer the pool never reached, or one being dialed, is not known to be gone.
    pub fn closed(&self, id: &EndpointId) -> bool {
        let Some(slot) = self.peers.lock().expect("pool lock").get(id).cloned() else {
            return false;
        };
        matches!(&*slot.lock().expect("slot lock"), State::Open { connection, .. } if connection.close_reason().is_some())
    }

    /// Connections currently open, for status and measurements.
    pub fn open_connections(&self) -> usize {
        self.peers
            .lock()
            .expect("pool lock")
            .values()
            .filter(|slot| matches!(&*slot.lock().expect("slot lock"), State::Open { connection, .. } if connection.close_reason().is_none()))
            .count()
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Mutex, time::Duration};

    use iroh::{RelayMode, endpoint::presets};
    use tokio::net::UdpSocket;

    use super::*;

    /// A UDP link to `target` that holds every datagram for `delay` each way, as a slow path to a peer does.
    async fn slow_link(target: SocketAddr, delay: Duration) -> SocketAddr {
        let outer = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let inner = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let link = outer.local_addr().unwrap();
        let dialer = Arc::new(Mutex::new(None));
        let pass = |from: Arc<UdpSocket>, to: Arc<UdpSocket>, toward: Box<dyn Fn(SocketAddr) -> Option<SocketAddr> + Send>| async move {
            let mut buffer = vec![0; 65536];
            while let Ok((len, sender)) = from.recv_from(&mut buffer).await {
                let Some(destination) = toward(sender) else { continue };
                let (bytes, to) = (buffer[..len].to_vec(), to.clone());
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    let _ = to.send_to(&bytes, destination).await;
                });
            }
        };
        let noted = dialer.clone();
        tokio::spawn(pass(
            outer.clone(),
            inner.clone(),
            Box::new(move |sender| {
                *noted.lock().unwrap() = Some(sender);
                Some(target)
            }),
        ));
        tokio::spawn(pass(inner, outer, Box::new(move |_| *dialer.lock().unwrap())));
        link
    }

    async fn endpoint(alpns: Vec<Vec<u8>>) -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .alpns(alpns)
            .transport_config(crate::transport())
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap()
    }

    /// A peer that takes every connection and keeps it, at its direct address.
    async fn accepting_peer() -> (Endpoint, EndpointAddr) {
        let peer = endpoint(vec![ALPN_PLAY.to_vec()]).await;
        let accepting = peer.clone();
        tokio::spawn(async move {
            let mut kept = Vec::new();
            while let Some(incoming) = accepting.accept().await {
                if let Ok(accepting) = incoming.accept()
                    && let Ok(connection) = accepting.await
                {
                    kept.push(connection);
                }
            }
        });
        let port = peer.bound_sockets().into_iter().find(SocketAddr::is_ipv4).unwrap().port();
        let addr = EndpointAddr::new(peer.id()).with_ip_addr(SocketAddr::from(([127, 0, 0, 1], port)));
        (peer, addr)
    }

    fn preamble() -> Preamble {
        Preamble {
            client: "127.0.0.1:1".parse().unwrap(),
            host: String::new(),
            network: "dev".into(),
            handshake: Default::default(),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_dial_that_ended_without_settling_its_slot_is_made_again() {
        let (_peer, addr) = accepting_peer().await;
        let pool = Pool::new(endpoint(vec![]).await);
        // As a dial task that panicked or was cancelled leaves it: still dialing, its answer an error.
        let slot = pool.peers.lock().unwrap().entry(addr.id).or_default().clone();
        let failed: Dial = async { Err(Arc::new(anyhow!("the dial task panicked"))) }.boxed().shared();
        *slot.lock().unwrap() = State::Dialing {
            addrs: addr.ip_addrs().copied().collect(),
            number: u64::MAX,
            dial: failed,
        };
        tokio::time::timeout(Duration::from_secs(5), pool.open(&addr, &preamble()))
            .await
            .expect("a stream in time")
            .expect("a stream on a new connection");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_retry_keeps_a_connection_someone_else_made_meanwhile() {
        let (_peer, addr) = accepting_peer().await;
        let pool = Pool::new(endpoint(vec![]).await);
        pool.open(&addr, &preamble()).await.unwrap();
        let made = pool.connection(&addr, None).await.unwrap();
        let dials = pool.dials.load(Ordering::Relaxed);
        // A player whose stream failed on an older connection gets the one made since, not another.
        let kept = pool.connection(&addr, Some(made.stable_id().wrapping_add(1))).await.unwrap();
        assert_eq!(kept.stable_id(), made.stable_id());
        assert_eq!(pool.dials.load(Ordering::Relaxed), dials, "dialed anew past a working connection");
        // One whose stream failed on this very connection gets a new one.
        let new = pool.connection(&addr, Some(made.stable_id())).await.unwrap();
        assert_ne!(new.stable_id(), made.stable_id());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_player_who_stops_waiting_leaves_the_connection_to_be_made() {
        let peer = endpoint(vec![ALPN_PLAY.to_vec()]).await;
        let accepting = peer.clone();
        tokio::spawn(async move {
            let mut kept = Vec::new();
            while let Some(incoming) = accepting.accept().await {
                if let Ok(accepting) = incoming.accept()
                    && let Ok(connection) = accepting.await
                {
                    kept.push(connection);
                }
            }
        });
        let port = peer.bound_sockets().into_iter().find(SocketAddr::is_ipv4).unwrap().port();
        let link = slow_link(SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).await;
        let pool = Pool::new(endpoint(vec![]).await);
        let addr = EndpointAddr::new(peer.id()).with_ip_addr(link);
        let preamble = Preamble {
            client: "127.0.0.1:1".parse().unwrap(),
            host: String::new(),
            network: "dev".into(),
            handshake: Default::default(),
        };

        // Over a link of 300 ms each way, connecting takes longer than this player waits.
        assert!(tokio::time::timeout(Duration::from_millis(100), pool.open(&addr, &preamble)).await.is_err());
        // The connection is made anyway, and the next player gets a stream on it at once.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while pool.open_connections() == 0 {
            assert!(
                std::time::Instant::now() < deadline,
                "the connection was dropped with the player who stopped waiting"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::timeout(Duration::from_millis(100), pool.open(&addr, &preamble))
            .await
            .expect("a stream at once")
            .unwrap();
    }
}
