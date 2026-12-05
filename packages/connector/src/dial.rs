//! Streams to other endpoints: one QUIC connection per peer, reused for every player, one stream each.

use std::{collections::HashMap, sync::Arc};

use anyhow::{Context, Result};
use connect_wire::{ALPN_PLAY, preamble::Preamble};
use iroh::{
    Endpoint, EndpointAddr, EndpointId,
    endpoint::{Connection, RecvStream, SendStream},
};
use tokio::sync::Mutex;

/// The connection to one peer, behind its own lock.
type Slot = Arc<Mutex<Option<Connection>>>;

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
        if let Some(connection) = slot.as_ref().filter(|connection| !fresh && connection.close_reason().is_none()) {
            return Ok(connection.clone());
        }
        let connection = self
            .endpoint
            .connect(addr.clone(), ALPN_PLAY)
            .await
            .with_context(|| format!("connecting to {}", addr.id.fmt_short()))?;
        *slot = Some(connection.clone());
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
            .filter(|slot| slot.try_lock().is_ok_and(|c| c.as_ref().is_some_and(|c| c.close_reason().is_none())))
            .count()
    }
}
