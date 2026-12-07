//! What the relay tests share: a fake Minecraft server, a stand-in for the platform, and starting a relay and
//! connectors. Each test binary uses part of it.
#![allow(dead_code)]

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc, Mutex, OnceLock, RwLock,
        atomic::{AtomicBool, AtomicU16, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use connect_wire::{
    handshake::{self, Intent},
    preamble::Preamble,
    reply,
};
use minekube_connector::{
    Config, Connector, DirectoryConfig, Events,
    api::Refused,
    directory::{self, BoxFuture, Directory, Instance, Load, Peers, Recorded, Route},
};
use relay::Relay;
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
    /// Takes players and never answers them, as a server that hangs.
    pub mute: AtomicBool,
    pub server: OnceLock<SocketAddr>,
    pub connector: OnceLock<Arc<Connector>>,
    pub sessions: Mutex<HashMap<u64, mpsc::UnboundedSender<Bytes>>>,
    pub clients: Mutex<Vec<SocketAddr>>,
}

impl Events for Bridge {
    fn session(&self, id: u64, preamble: &Preamble) {
        self.clients.lock().unwrap().push(preamble.client);
        if self.mute.load(Ordering::Relaxed) {
            self.sessions.lock().unwrap().insert(id, mpsc::unbounded_channel().0);
            return;
        }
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

pub fn instance(connector: &Connector, labels: &[(&str, &str)]) -> Instance {
    let addr = connector.addr();
    Instance {
        id: connector.id().to_string().parse().unwrap(),
        labels: labels
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect::<std::collections::HashMap<_, _>>()
            .into(),
        online: true,
        load: Load {
            ready: true,
            players: 0,
            max_players: 0,
        },
        relay: addr.relay_urls().next().map(|url| url.to_string()),
        addrs: addr.ip_addrs().map(|ip| ip.to_string()).collect(),
    }
}

pub async fn start_relay(directory: directory::Shared, relay_listen: SocketAddr, key: PathBuf) -> Relay {
    start_relay_with(directory, relay_listen, key, relay::hold::Holding::default()).await
}

/// A relay that holds joins with `holding`.
pub async fn start_relay_with(directory: directory::Shared, relay_listen: SocketAddr, key: PathBuf, holding: relay::hold::Holding) -> Relay {
    Relay::start_with(
        relay::Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            relay_listen,
            relay_url: None,
            key,
            directory,
            domain: "localhost".into(),
            default_network: Some("dev".into()),
            tls: None,
        },
        holding,
    )
    .await
    .unwrap()
}

pub async fn start_connector(bridge: Arc<Bridge>, scratch: &std::path::Path, name: &str, relay: &Relay, directory: directory::Shared) -> Arc<Connector> {
    let config = Config {
        key: scratch.join(format!("{name}.key")),
        network: Some("dev".into()),
        join: None,
        relays: vec![relay.relay_url.to_string()],
        labels: Default::default(),
        // Unused: the connector shares the relay's in-memory directory.
        directory: DirectoryConfig::File(scratch.join("unused.json")),
        servers: Default::default(),
        bundles: None,
        load: None,
        platform: "test".into(),
        version: "0".into(),
    };
    let connector = Arc::new(Connector::start_with(config, Some(directory), bridge).await.unwrap());
    tokio::time::timeout(Duration::from_secs(10), connector.online())
        .await
        .expect("connector online");
    connector
}

/// A directory that answers from `recorded`, or fails every lookup while `failing`, as an API that is down, or
/// refuses each with the status `refusing` holds (0 for none), as one that no longer counts the caller in.
#[derive(Default)]
pub struct Flaky {
    pub recorded: RwLock<Recorded>,
    pub failing: AtomicBool,
    pub refusing: AtomicU16,
}

impl Flaky {
    fn check(&self) -> anyhow::Result<()> {
        let refusing = self.refusing.load(Ordering::Relaxed);
        if refusing != 0 {
            return Err(Refused {
                what: "v1/select".into(),
                status: refusing.try_into().unwrap(),
                body: String::new(),
            }
            .into());
        }
        if self.failing.load(Ordering::Relaxed) {
            anyhow::bail!("the API is down");
        }
        Ok(())
    }
}

impl Directory for Flaky {
    fn route<'a>(&'a self, host: &'a str, wake: bool) -> BoxFuture<'a, anyhow::Result<Option<Route>>> {
        Box::pin(async move {
            self.check()?;
            self.recorded.route(host, wake).await
        })
    }

    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, anyhow::Result<Vec<Instance>>> {
        Box::pin(async move {
            self.check()?;
            self.recorded.select(selector).await
        })
    }

    fn peers(&self) -> BoxFuture<'_, anyhow::Result<Peers>> {
        Box::pin(async move {
            self.check()?;
            self.recorded.peers().await
        })
    }
}
