//! Streams to other endpoints: one QUIC connection per peer, reused for every player, one stream each.

use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
};

use anyhow::{Context, Result};
use connect_wire::{ALPN_PLAY, preamble::Preamble};
use iroh::{
    Endpoint, EndpointAddr, EndpointId,
    endpoint::{Connection, RecvStream, SendStream},
};
use tokio::sync::Mutex;

/// How long opening a stream to a peer may take, connecting included, before the caller gives up on it.
pub const OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// The connection to one peer with the direct addresses it was dialed at, behind its own lock.
type Slot = Arc<Mutex<Option<(BTreeSet<std::net::SocketAddr>, Connection)>>>;

/// Open connections by peer. Each peer has its own lock, so dialing one does not hold up the others.
#[derive(Debug, Clone)]
pub struct Pool {
    endpoint: Endpoint,
    peers: Arc<std::sync::Mutex<HashMap<EndpointId, Slot>>>,
}

impl Pool {
    pub fn new(endpoint: Endpoint) -> Self {
        Self {
            endpoint,
            peers: Default::default(),
        }
    }

    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    async fn connection(&self, addr: &EndpointAddr, fresh: bool) -> Result<Connection> {
        let slot = self.peers.lock().expect("pool lock").entry(addr.id).or_default().clone();
        let mut slot = slot.lock().await;
        // A peer under new direct addresses is a restarted process (or one on a new network): its old
        // connection may be dead without knowing it yet, so new players get a new one. Players on the old
        // connection stay on it for as long as it lives.
        let addrs: BTreeSet<_> = addr.ip_addrs().copied().collect();
        if let Some((_, connection)) = slot
            .as_ref()
            .filter(|(dialed, connection)| !fresh && *dialed == addrs && connection.close_reason().is_none())
        {
            return Ok(connection.clone());
        }
        let connection = self
            .endpoint
            .connect(addr.clone(), ALPN_PLAY)
            .await
            .with_context(|| format!("connecting to {}", addr.id.fmt_short()))?;
        *slot = Some((addrs, connection.clone()));
        Ok(connection)
    }

    /// Opens a player stream to `addr` and writes `preamble` on it, reusing the connection to that
    /// peer if it has one, and connecting anew once if that connection turns out to be gone.
    pub async fn open(&self, addr: &EndpointAddr, preamble: &Preamble) -> Result<(SendStream, RecvStream)> {
        let encoded = preamble.encode();
        let mut last = None;
        for fresh in [false, true] {
            let connection = match self.connection(addr, fresh).await {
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
                Err(error) => last = Some(anyhow::Error::from(error).context("opening a stream")),
            }
        }
        Err(last.expect("tried at least once"))
    }

    /// Connections currently open, for status and measurements.
    pub fn open_connections(&self) -> usize {
        self.peers
            .lock()
            .expect("pool lock")
            .values()
            .filter(|slot| slot.try_lock().is_ok_and(|c| c.as_ref().is_some_and(|(_, c)| c.close_reason().is_none())))
            .count()
    }
}
