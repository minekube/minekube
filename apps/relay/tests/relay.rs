//! Relay and connector together, with a fake Minecraft server behind the connector: what a player sends
//! arrives unchanged, many players share one connection, a restarted relay reaches the connector again,
//! and only the relay and the network's own instances get in.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, RwLock},
    time::{Duration, Instant},
};

use bytes::Bytes;
use connect_wire::{
    ALPN_PLAY,
    handshake::{self, Intent},
    preamble::Preamble,
    reply, varint,
};
use iroh::{Endpoint, RelayMode, endpoint::presets};
use minekube_connector::{
    Config, Connector, DirectoryConfig, Events,
    directory::{Instance, Recorded, Route, Status},
};
use relay::Relay;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::mpsc,
};

fn scratch(name: &str) -> PathBuf {
    let directory = std::env::temp_dir().join(format!("minekube-relay-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::create_dir_all(&directory).unwrap();
    directory
}

/// A fake Minecraft server: answers server list pings, echoes everything after a login handshake, and
/// reports each handshake it saw.
async fn fake_server() -> (SocketAddr, mpsc::UnboundedReceiver<Bytes>) {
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
struct Bridge {
    server: OnceLock<SocketAddr>,
    connector: OnceLock<Arc<Connector>>,
    sessions: Mutex<HashMap<u64, mpsc::UnboundedSender<Bytes>>>,
    clients: Mutex<Vec<SocketAddr>>,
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

struct Setup {
    directory: Arc<RwLock<Recorded>>,
    relay: Option<Relay>,
    relay_listen: SocketAddr,
    relay_key: PathBuf,
    connector: Arc<Connector>,
    bridge: Arc<Bridge>,
    handshakes: mpsc::UnboundedReceiver<Bytes>,
    scratch: PathBuf,
}

fn instance(connector: &Connector, labels: &[(&str, &str)]) -> Instance {
    let addr = connector.addr();
    Instance {
        id: connector.id().to_string(),
        labels: labels.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        status: Status {
            online: true,
            ready: true,
            players: 0,
            max_players: 0,
        },
        relay: addr.relay_urls().next().map(|url| url.to_string()),
        addrs: addr.ip_addrs().map(|ip| ip.to_string()).collect(),
    }
}

async fn start_relay(directory: Arc<RwLock<Recorded>>, relay_listen: SocketAddr, key: PathBuf) -> Relay {
    Relay::start(relay::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_listen,
        relay_url: None,
        key,
        directory,
        default_network: Some("dev".into()),
    })
    .await
    .unwrap()
}

async fn start_connector(bridge: Arc<Bridge>, scratch: &std::path::Path, name: &str, relay: &Relay, directory: &Arc<RwLock<Recorded>>) -> Arc<Connector> {
    let file = scratch.join(format!("{name}-directory.json"));
    std::fs::write(&file, "{}").unwrap();
    let config = Config {
        key: scratch.join(format!("{name}.key")),
        network: "dev".into(),
        relays: vec![relay.relay_url.to_string()],
        labels: Default::default(),
        directory: DirectoryConfig::File(file.clone()),
        servers: Default::default(),
    };
    let connector = Arc::new(Connector::start(config, bridge).await.unwrap());
    tokio::time::timeout(Duration::from_secs(10), connector.online())
        .await
        .expect("connector online");
    // Connectors read the file; keep it in step with the in-memory directory the relay reads.
    let directory = directory.clone();
    tokio::spawn(async move {
        loop {
            let recorded = directory.read().unwrap().clone();
            let _ = std::fs::write(&file, serde_json::to_string(&recorded).unwrap());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    connector
}

async fn setup(name: &str) -> Setup {
    let _ = tracing_subscriber::fmt()
        .with_test_writer()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .try_init();
    let scratch = scratch(name);
    let (server, handshakes) = fake_server().await;
    let directory = Arc::new(RwLock::new(Recorded::default()));
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay_key = scratch.join("relay.key");
    let relay = start_relay(directory.clone(), relay_listen, relay_key.clone()).await;
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(server).unwrap();
    let connector = start_connector(bridge.clone(), &scratch, "paper", &relay, &directory).await;
    bridge.connector.set(connector.clone()).map_err(|_| ()).unwrap();
    {
        let mut recorded = directory.write().unwrap();
        recorded.routes.insert(
            "dev".into(),
            Route {
                network: "dev".into(),
                instances: vec![instance(&connector, &[("stage", "lobby")])],
            },
        );
        recorded.peers.relays.push(relay.id.to_string());
    }
    Setup {
        directory,
        relay: Some(relay),
        relay_listen,
        relay_key,
        connector,
        bridge,
        handshakes,
        scratch,
    }
}

impl Drop for Setup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.scratch);
    }
}

fn status_request() -> Vec<u8> {
    vec![1, 0]
}

/// Reads one packet frame and returns its body (id included).
async fn read_packet(stream: &mut TcpStream) -> Vec<u8> {
    let mut len = 0usize;
    for shift in (0..21).step_by(7) {
        let byte = stream.read_u8().await.unwrap();
        len |= usize::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            break;
        }
    }
    let mut body = vec![0; len];
    stream.read_exact(&mut body).await.unwrap();
    body
}

fn login_start(name: &str) -> Vec<u8> {
    let mut body = vec![0];
    varint::put_bytes(&mut body, name.as_bytes());
    body.extend_from_slice(&[0x12; 16]);
    let mut frame = Vec::new();
    varint::put(&mut frame, body.len() as i32);
    frame.extend(body);
    frame
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn passes_status_and_login_unchanged() {
    let mut setup = setup("unchanged").await;
    let relay = setup.relay.as_ref().unwrap().listen;

    // A server list ping reaches the server and its answer comes back.
    let mut ping = TcpStream::connect(relay).await.unwrap();
    let status = handshake::encode(775, "localhost", 25565, Intent::Status);
    ping.write_all(&status).await.unwrap();
    ping.write_all(&status_request()).await.unwrap();
    let answer = read_packet(&mut ping).await;
    assert!(String::from_utf8_lossy(&answer).contains("fake server"));
    ping.write_all(&[9, 1, 1, 2, 3, 4, 5, 6, 7, 8]).await.unwrap();
    assert_eq!(read_packet(&mut ping).await, vec![1, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert_eq!(setup.handshakes.recv().await.unwrap(), status);

    // A login: the handshake arrives as typed (Forge marker included), then every byte after it.
    let mut join = TcpStream::connect(relay).await.unwrap();
    let login = handshake::encode(775, "Dev.Play.Localhost.\0FML3\0", 25565, Intent::Login);
    let start = login_start("Steve");
    join.write_all(&[login.as_ref(), &start].concat()).await.unwrap();
    assert_eq!(setup.handshakes.recv().await.unwrap(), login);
    let mut echoed = vec![0; start.len()];
    join.read_exact(&mut echoed).await.unwrap();
    assert_eq!(echoed, start);
    // The platform saw the player's real address, as the relay saw it.
    assert!(setup.bridge.clients.lock().unwrap().contains(&join.local_addr().unwrap()));

    // The player leaves; the session ends on the connector.
    drop(join);
    let deadline = Instant::now() + Duration::from_secs(5);
    while setup.connector.sessions() > 0 {
        assert!(Instant::now() < deadline, "session still open");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn carries_200_players_at_once() {
    let setup = setup("parallel").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    let started = Instant::now();
    // Connected one after another: macOS caps a listen backlog at 128, which 200 SYNs at once overflow.
    let mut connected = Vec::new();
    for _ in 0..200 {
        connected.push(TcpStream::connect(relay).await.unwrap());
    }
    let players = connected.into_iter().enumerate().map(|(n, mut stream)| {
        tokio::spawn(async move {
            let payload: Vec<u8> = (0..32 << 10).map(|i| (i * 7 + n) as u8).collect();
            stream.write_all(&handshake::encode(775, "localhost", 25565, Intent::Login)).await.unwrap();
            stream.write_all(&payload).await.unwrap();
            let mut echoed = vec![0; payload.len()];
            stream.read_exact(&mut echoed).await.unwrap();
            assert_eq!(echoed, payload, "player {n}");
            stream
        })
    });
    let mut streams = Vec::new();
    for player in players {
        streams.push(player.await.unwrap());
    }
    assert_eq!(setup.connector.sessions(), 200);
    assert_eq!(setup.relay.as_ref().unwrap().streams(), 200);
    eprintln!("200 players echoed 32 KiB each in {:?}", started.elapsed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reaches_the_connector_after_a_relay_restart() {
    let mut setup = setup("restart").await;
    let join = |relay: SocketAddr| async move {
        let mut stream = TcpStream::connect(relay).await.unwrap();
        stream.write_all(&handshake::encode(775, "localhost", 25565, Intent::Login)).await.unwrap();
        stream.write_all(b"hello").await.unwrap();
        let mut echoed = [0; 5];
        tokio::time::timeout(Duration::from_secs(20), stream.read_exact(&mut echoed))
            .await
            .expect("echo in time")
            .unwrap();
        assert_eq!(&echoed, b"hello");
    };
    join(setup.relay.as_ref().unwrap().listen).await;
    setup.relay.take().unwrap().stop().await;

    // Same key and address: the connector's home relay comes back and the new relay dials through it.
    let restarted = Instant::now();
    let relay = start_relay(setup.directory.clone(), setup.relay_listen, setup.relay_key.clone()).await;
    tokio::time::timeout(Duration::from_secs(30), setup.connector.online())
        .await
        .expect("connector back online");
    join(relay.listen).await;
    eprintln!("reachable again {:?} after the relay restarted", restarted.elapsed());
    setup.relay = Some(relay);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refuses_joins_it_cannot_place() {
    let setup = setup("refuse").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    setup.directory.write().unwrap().routes.get_mut("dev").unwrap().instances[0].status.ready = false;
    // Wait out the relay's route cache.
    tokio::time::sleep(Duration::from_millis(5200)).await;
    let refused = |intent| async move {
        let mut stream = TcpStream::connect(relay).await.unwrap();
        stream.write_all(&handshake::encode(775, "localhost", 25565, intent)).await.unwrap();
        if intent == Intent::Status {
            stream.write_all(&status_request()).await.unwrap();
        }
        // The first read may still see the stale route being renewed; the answer is the same.
        String::from_utf8_lossy(&read_packet(&mut stream).await).to_string()
    };
    let mut answer = refused(Intent::Login).await;
    if !answer.contains("No server of dev") {
        answer = refused(Intent::Login).await;
    }
    assert!(answer.contains("No server of dev is reachable"), "{answer}");
    assert!(refused(Intent::Status).await.contains(r#""name":"offline""#));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn admits_only_relays_and_its_own_network() {
    let setup = setup("boundary").await;
    let target = setup.connector.addr();
    let stranger = |name: &'static str| {
        let relay_url = setup.relay.as_ref().unwrap().relay_url.clone();
        let key = minekube_connector::key::load_or_create(&setup.scratch.join(format!("{name}.key"))).unwrap();
        async move {
            Endpoint::builder(presets::Minimal)
                .secret_key(key)
                .relay_mode(RelayMode::custom([relay_url]))
                .bind()
                .await
                .unwrap()
        }
    };
    let try_session = |endpoint: Endpoint| {
        let target = target.clone();
        async move {
            let connection = endpoint.connect(target, ALPN_PLAY).await.unwrap();
            let (mut send, mut recv) = connection.open_bi().await.unwrap();
            let preamble = Preamble {
                client: "198.51.100.1:4000".parse().unwrap(),
                host: "localhost".into(),
                network: "dev".into(),
                handshake: handshake::encode(775, "localhost", 25565, Intent::Login),
            };
            send.write_all(&preamble.encode()).await.unwrap();
            send.write_all(b"ping!").await.unwrap();
            let mut echoed = [0; 5];
            tokio::time::timeout(Duration::from_secs(10), recv.read_exact(&mut echoed))
                .await
                .map(|read| read.ok().map(|_| echoed))
        }
    };

    // An unknown key and an instance of another network (named by no directory of this one) are refused.
    let unknown = stranger("unknown").await;
    assert!(!matches!(try_session(unknown).await, Ok(Some(_))), "an unknown key got a session");
    // A key of the same network is admitted, but its preamble's client address is not trusted.
    let sibling = stranger("sibling").await;
    setup.directory.write().unwrap().peers.instances.push(sibling.id().to_string());
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(try_session(sibling).await.unwrap(), Some(*b"ping!"));
    let clients = setup.bridge.clients.lock().unwrap().clone();
    assert!(!clients.iter().any(|client| client.to_string() == "198.51.100.1:4000"), "{clients:?}");
    assert!(clients.iter().any(|client| client.ip().is_unspecified()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forwards_a_loopback_port_to_a_selected_instance() {
    let mut setup = setup("forward").await;
    // A second instance of the network, a proxy, reaches the first through a selector.
    let proxy_bridge = Arc::new(Bridge::default());
    let proxy = start_connector(proxy_bridge, &setup.scratch, "velocity", setup.relay.as_ref().unwrap(), &setup.directory).await;
    {
        let mut recorded = setup.directory.write().unwrap();
        recorded
            .selections
            .insert("stage=lobby".into(), vec![instance(&setup.connector, &[("stage", "lobby")])]);
        recorded.peers.instances.push(proxy.id().to_string());
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let port = proxy.forward("stage=lobby").unwrap();
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let login = handshake::encode(775, "127.0.0.1", 25580, Intent::Login);
    stream.write_all(&login).await.unwrap();
    stream.write_all(b"from velocity").await.unwrap();
    let mut echoed = [0; 13];
    tokio::time::timeout(Duration::from_secs(10), stream.read_exact(&mut echoed))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&echoed, b"from velocity");
    assert_eq!(setup.handshakes.recv().await.unwrap(), login);
}
