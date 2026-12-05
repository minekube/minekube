//! What the relay tests share: a fake Minecraft server and a stand-in for the platform.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};

use bytes::Bytes;
use connect_wire::{
    handshake::{self, Intent},
    preamble::Preamble,
    reply,
};
use minekube_connector::{Connector, Events};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::mpsc,
};

pub fn scratch(name: &str) -> PathBuf {
    let directory = std::env::temp_dir().join(format!("minekube-relay-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::create_dir_all(&directory).unwrap();
    directory
}

/// A fake Minecraft server: answers server list pings, echoes everything after a login handshake, and
/// reports each handshake it saw.
pub async fn fake_server() -> (SocketAddr, mpsc::UnboundedReceiver<Bytes>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (seen, handshakes) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let seen = seen.clone();
            tokio::spawn(async move {
                let Ok(handshake) = handshake::read(&mut stream).await else { return };
                let _ = seen.send(handshake.raw.clone());
                if handshake.intent == Intent::Status {
                    let _ = reply::answer_status(&mut stream, reply::offline_status(handshake.protocol, "fake server")).await;
                } else {
                    let (mut read, mut write) = stream.split();
                    let _ = tokio::io::copy(&mut read, &mut write).await;
                }
            });
        }
    });
    (addr, handshakes)
}

/// Stands in for the platform: each session becomes a TCP connection to the fake server, as the JVM
/// side turns each into a local Netty channel.
#[derive(Default)]
pub struct Bridge {
    pub server: OnceLock<SocketAddr>,
    pub connector: OnceLock<Arc<Connector>>,
    pub sessions: Mutex<HashMap<u64, mpsc::UnboundedSender<Bytes>>>,
    pub clients: Mutex<Vec<SocketAddr>>,
}

impl Events for Bridge {
    fn session(&self, id: u64, preamble: &Preamble) {
        self.clients.lock().unwrap().push(preamble.client);
        let (to_server, mut from_player) = mpsc::unbounded_channel::<Bytes>();
        self.sessions.lock().unwrap().insert(id, to_server);
        let server = *self.server.get().unwrap();
        let connector = self.connector.get().unwrap().clone();
        tokio::spawn(async move {
            let mut stream = TcpStream::connect(server).await.unwrap();
            let mut buffer = vec![0; 16 << 10];
            loop {
                tokio::select! {
                    bytes = from_player.recv() => match bytes {
                        Some(bytes) => stream.write_all(&bytes).await.unwrap(),
                        None => return,
                    },
                    read = stream.read(&mut buffer) => match read {
                        Ok(0) | Err(_) => return connector.close(id),
                        Ok(n) => { connector.write(id, &buffer[..n]); }
                    },
                }
            }
        });
    }

    fn data(&self, id: u64, bytes: &[u8]) {
        if let Some(session) = self.sessions.lock().unwrap().get(&id) {
            let _ = session.send(Bytes::copy_from_slice(bytes));
        }
    }

    fn writable(&self, _: u64) {}

    fn closed(&self, id: u64, _: &str) {
        self.sessions.lock().unwrap().remove(&id);
    }
}
