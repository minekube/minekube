//! Player streams arriving at this instance, each handed to the platform as a session.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use connect_wire::{ALPN_PLAY, preamble::Preamble};
use iroh::{
    Endpoint,
    endpoint::{Connection, Incoming, RecvStream, SendStream},
};
use tokio::sync::{Notify, mpsc, watch};
use tracing::{debug, info, warn};

use crate::{Peer, Shared};

/// Bytes queued for a player above which [`crate::Connector::write`] asks the platform to stop reading.
const HIGH_WATER: usize = 1 << 20;
/// Bytes queued below which a full queue counts as writable again.
const LOW_WATER: usize = 256 << 10;
/// The most bytes handed to the platform in one [`crate::Events::data`] call.
const CHUNK: usize = 64 << 10;

struct Handle {
    out: mpsc::UnboundedSender<Bytes>,
    queued: Arc<AtomicUsize>,
    full: Arc<AtomicBool>,
    paused: watch::Sender<bool>,
    stop: Arc<Notify>,
}

#[derive(Default)]
pub struct Table {
    next: AtomicU64,
    handles: Mutex<HashMap<u64, Handle>>,
}

impl Table {
    pub fn write(&self, id: u64, bytes: &[u8]) -> bool {
        let handles = self.handles.lock().expect("sessions lock");
        let Some(handle) = handles.get(&id) else { return true };
        let queued = handle.queued.fetch_add(bytes.len(), Ordering::AcqRel) + bytes.len();
        if handle.out.send(Bytes::copy_from_slice(bytes)).is_err() {
            return true;
        }
        if queued <= HIGH_WATER {
            return true;
        }
        handle.full.store(true, Ordering::Release);
        // Drained meanwhile: the writer may have missed the flag, so this call answers for it.
        handle.queued.load(Ordering::Acquire) <= LOW_WATER && handle.full.swap(false, Ordering::AcqRel)
    }

    pub fn pause(&self, id: u64, paused: bool) {
        if let Some(handle) = self.handles.lock().expect("sessions lock").get(&id) {
            handle.paused.send_replace(paused);
        }
    }

    pub fn close(&self, id: u64) {
        if let Some(handle) = self.handles.lock().expect("sessions lock").remove(&id) {
            handle.stop.notify_one();
        }
    }

    pub fn len(&self) -> usize {
        self.handles.lock().expect("sessions lock").len()
    }

    /// Removes a session the player side ended; `false` if the platform closed it first.
    fn end(&self, id: u64) -> bool {
        self.handles.lock().expect("sessions lock").remove(&id).is_some()
    }
}

/// Takes connections from relays and other instances until the endpoint closes.
pub async fn accept(endpoint: Endpoint, shared: Arc<Shared>) {
    while let Some(incoming) = endpoint.accept().await {
        let shared = shared.clone();
        tokio::spawn(async move {
            if let Err(error) = connection(incoming, shared).await {
                debug!("incoming connection ended: {error:#}");
            }
        });
    }
}

async fn connection(incoming: Incoming, shared: Arc<Shared>) -> anyhow::Result<()> {
    let connection: Connection = incoming.accept()?.await?;
    let peer = connection.remote_id();
    if connection.alpn() != ALPN_PLAY {
        connection.close(1u8.into(), b"unknown protocol");
        return Ok(());
    }
    let Some(kind) = shared.peer(peer).await else {
        warn!(peer = %peer, "refused a connection from a peer the directory does not name");
        connection.close(2u8.into(), b"not allowed");
        return Ok(());
    };
    info!(peer = %peer.fmt_short(), ?kind, "peer connected");
    loop {
        let (send, recv) = connection.accept_bi().await?;
        let shared = shared.clone();
        tokio::spawn(async move { session(shared, kind, send, recv).await });
    }
}

async fn session(shared: Arc<Shared>, kind: Peer, send: SendStream, mut recv: RecvStream) {
    let mut preamble = match tokio::time::timeout(Duration::from_secs(5), Preamble::read(&mut recv)).await {
        Ok(Ok(preamble)) => preamble,
        Ok(Err(error)) => return warn!("dropped a stream: {error}"),
        Err(_) => return warn!("dropped a stream: no preamble within 5 s"),
    };
    if kind == Peer::Instance {
        // Only relays vouch for the player's address; another instance says it through its own protocol (modern forwarding).
        preamble.client = std::net::SocketAddr::from(([0, 0, 0, 0], 0));
    }
    let table = &shared.sessions;
    let id = table.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (out, queue) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let full = Arc::new(AtomicBool::new(false));
    let (paused, mut resumed) = watch::channel(false);
    let stop = Arc::new(Notify::new());
    table.handles.lock().expect("sessions lock").insert(
        id,
        Handle {
            out,
            queued: queued.clone(),
            full: full.clone(),
            paused,
            stop: stop.clone(),
        },
    );
    debug!(id, client = %preamble.client, host = %preamble.host, "session");

    let events = shared.events.clone();
    events.session(id, &preamble);
    if !preamble.handshake.is_empty() {
        events.data(id, &preamble.handshake);
    }
    tokio::spawn(write(id, preamble.client, send, queue, queued, full, events.clone()));

    let reason = loop {
        if resumed.wait_for(|paused| !paused).await.is_err() {
            break None;
        }
        tokio::select! {
            read = recv.read_chunk(CHUNK) => match read {
                Ok(Some(bytes)) => events.data(id, &bytes),
                Ok(None) => break Some("closed".to_string()),
                Err(error) => break Some(error.to_string()),
            },
            _ = stop.notified() => break None,
        }
    };
    let _ = recv.stop(0u8.into());
    if let Some(reason) = reason
        && table.end(id)
    {
        events.closed(id, &reason);
    }
}

async fn write(
    id: u64,
    client: std::net::SocketAddr,
    mut send: SendStream,
    mut queue: mpsc::UnboundedReceiver<Bytes>,
    queued: Arc<AtomicUsize>,
    full: Arc<AtomicBool>,
    events: Arc<dyn crate::Events>,
) {
    // The platform answers a login or a ping at once; a session it stays silent on is a join that hangs on its side.
    let mut next = match tokio::time::timeout(crate::ANSWER_WARNING, queue.recv()).await {
        Ok(next) => next,
        Err(_) => {
            warn!(id, %client, "the platform has not answered the player within {:?}", crate::ANSWER_WARNING);
            queue.recv().await
        }
    };
    while let Some(bytes) = next {
        if send.write_all(&bytes).await.is_err() {
            return;
        }
        let left = queued.fetch_sub(bytes.len(), Ordering::AcqRel) - bytes.len();
        if left <= LOW_WATER && full.swap(false, Ordering::AcqRel) {
            events.writable(id);
        }
        next = queue.recv().await;
    }
    let _ = send.finish();
    // Keep the stream until the peer has everything, so a close right after a write still delivers it.
    let _ = tokio::time::timeout(Duration::from_secs(10), send.stopped()).await;
}
