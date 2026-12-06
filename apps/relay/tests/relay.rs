//! Relay and connector together, with a fake Minecraft server behind the connector: what a player sends
//! arrives unchanged, many players share one connection, a restarted relay reaches the connector again,
//! and only the relay and the network's own instances get in.

use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc, RwLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

mod common;

use bytes::Bytes;
use common::{Bridge, Flaky, fake_server, instance, scratch, start_connector, start_relay};
use connect_wire::{
    ALPN_PLAY,
    handshake::{self, Intent},
    preamble::Preamble,
    varint,
};
use iroh::{Endpoint, RelayMode, endpoint::presets};
use minekube_connector::{
    Connector,
    directory::{BoxFuture, Directory, Instance, Peers, Recorded, Route},
};
use relay::Relay;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
};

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

async fn setup(name: &str) -> Setup {
    let _ = tracing_subscriber::fmt()
        .with_test_writer()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()))
        .try_init();
    let scratch = scratch(name);
    let (server, handshakes) = fake_server().await;
    let directory = Arc::new(RwLock::new(Recorded::default()));
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay_key = scratch.join("relay.key");
    let relay = start_relay(directory.clone(), relay_listen, relay_key.clone()).await;
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(server).unwrap();
    let connector = start_connector(bridge.clone(), &scratch, "paper", &relay, directory.clone()).await;
    bridge.connector.set(connector.clone()).map_err(|_| ()).unwrap();
    {
        let mut recorded = directory.write().unwrap();
        recorded.routes.insert(
            "dev".into(),
            Route {
                network: "dev".parse().unwrap(),
                instances: vec![instance(&connector, &[("stage", "lobby")])],
            },
        );
        recorded.peers.relays.push(relay.id.to_string().parse().unwrap());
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
    let players = connected
        .into_iter()
        .enumerate()
        .map(|(n, mut stream)| {
            tokio::spawn(async move {
                let payload: Vec<u8> = (0..32 << 10).map(|i| (i * 7 + n) as u8).collect();
                let sent = async {
                    stream.write_all(&handshake::encode(775, "localhost", 25565, Intent::Login)).await?;
                    stream.write_all(&payload).await
                };
                if let Err(error) = sent.await {
                    // A refused player gets the reason as a login disconnect before the relay closes.
                    let mut answer = Vec::new();
                    let _ = stream.read_to_end(&mut answer).await;
                    panic!("player {n}: {error}, the relay answered {:?}", String::from_utf8_lossy(&answer));
                }
                let mut echoed = vec![0; payload.len()];
                stream.read_exact(&mut echoed).await.unwrap();
                assert_eq!(echoed, payload, "player {n}");
                stream
            })
        })
        // Spawned before any is awaited: all 200 send at once, as the name says.
        .collect::<Vec<_>>();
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
    setup.directory.write().unwrap().routes.get_mut("dev").unwrap().instances[0].load.ready = false;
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

/// What the relay answers a join for `host`: the reason of its login disconnect.
async fn refusal(relay: SocketAddr, host: &str) -> String {
    let mut stream = TcpStream::connect(relay).await.unwrap();
    stream.write_all(&handshake::encode(775, host, 25565, Intent::Login)).await.unwrap();
    String::from_utf8_lossy(&read_packet(&mut stream).await).to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tells_players_to_try_again_while_the_registry_does_not_answer() {
    let scratch = scratch("lookup");
    let directory = Arc::new(Flaky::default());
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = start_relay(directory.clone(), relay_listen, scratch.join("relay.key")).await;
    // The registry knows no such network: the address leads nowhere.
    let missing = refusal(relay.listen, "nowhere.localhost").await;
    assert!(missing.contains("does not lead to a Minekube network"), "{missing}");
    // The registry does not answer about a host the relay has not cached: nothing says the address is wrong.
    directory.failing.store(true, Ordering::Relaxed);
    let failed = refusal(relay.listen, "unknown.localhost").await;
    assert!(failed.contains("Try again in a moment"), "{failed}");
    assert!(!failed.contains("does not lead"), "{failed}");
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&scratch);
}

/// A registry that takes 4 s for every route, and counts how many it is asked for at once.
#[derive(Default)]
struct Slow {
    asking: AtomicUsize,
    most: AtomicUsize,
}

impl Directory for Slow {
    fn route<'a>(&'a self, _host: &'a str) -> BoxFuture<'a, anyhow::Result<Option<Route>>> {
        Box::pin(async move {
            let asking = self.asking.fetch_add(1, Ordering::SeqCst) + 1;
            self.most.fetch_max(asking, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_secs(4)).await;
            self.asking.fetch_sub(1, Ordering::SeqCst);
            Ok(None)
        })
    }

    fn select<'a>(&'a self, _selector: &'a str) -> BoxFuture<'a, anyhow::Result<Vec<Instance>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn peers(&self) -> BoxFuture<'_, anyhow::Result<Peers>> {
        Box::pin(async { Ok(Recorded::default().peers) })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn asks_the_registry_about_only_so_many_unknown_hosts_at_once() {
    let scratch = scratch("lookups");
    let directory = Arc::new(Slow::default());
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = start_relay(directory.clone(), relay_listen, scratch.join("relay.key")).await;
    // Players for made-up hosts, more than may be looked up at once.
    let players: Vec<_> = (0..relay::MAX_LOOKUPS + 10)
        .map(|n| {
            let listen = relay.listen;
            tokio::spawn(async move { refusal(listen, &format!("made-up-{n}.localhost")).await })
        })
        .collect();
    let mut answers = Vec::new();
    for player in players {
        answers.push(player.await.unwrap());
    }
    assert!(
        directory.most.load(Ordering::SeqCst) <= relay::MAX_LOOKUPS,
        "{} at once",
        directory.most.load(Ordering::SeqCst)
    );
    // The ones past the limit hear to try again; the others, that the address leads nowhere.
    let again = answers.iter().filter(|answer| answer.contains("Try again in a moment")).count();
    assert_eq!(again, 10, "{answers:?}");
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&scratch);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forwards_past_an_instance_that_does_not_answer_and_while_the_registry_does_not() {
    let setup = setup("forward-next").await;
    let directory = Arc::new(Flaky::default());
    let proxy = start_connector(
        Arc::new(Bridge::default()),
        &setup.scratch,
        "velocity",
        setup.relay.as_ref().unwrap(),
        directory.clone(),
    )
    .await;
    // First in line, with the most room: an instance that went away, which the relay it named no longer knows.
    let gone = Instance {
        id: minekube_connector::key::load_or_create(&setup.scratch.join("gone.key"))
            .unwrap()
            .public()
            .to_string()
            .parse()
            .unwrap(),
        addrs: Vec::new(),
        ..instance(&setup.connector, &[("stage", "lobby")])
    };
    let mut lobby = instance(&setup.connector, &[("stage", "lobby")]);
    lobby.load.max_players = 100;
    {
        let mut recorded = directory.recorded.write().unwrap();
        recorded.selections.insert("stage=lobby".into(), vec![gone, lobby]);
        recorded.peers = setup.directory.read().unwrap().peers.clone();
    }
    setup.directory.write().unwrap().peers.instances.push(proxy.id().to_string().parse().unwrap());
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let port = proxy.forward("stage=lobby").unwrap();
    let echo = |message: &'static [u8]| async move {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(&handshake::encode(775, "127.0.0.1", 25580, Intent::Login)).await.unwrap();
        stream.write_all(message).await.unwrap();
        let mut echoed = vec![0; message.len()];
        tokio::time::timeout(Duration::from_secs(10), stream.read_exact(&mut echoed))
            .await
            .expect("echo in time")
            .unwrap();
        assert_eq!(echoed, message);
    };
    echo(b"past the gone one").await;
    // The registry stops answering: the proxy keeps forwarding with what it last heard.
    directory.failing.store(true, Ordering::Relaxed);
    echo(b"while the registry is down").await;
    // The registry answers that this proxy may not select (it left the network): no last answer stands in.
    directory.refusing.store(403, Ordering::Relaxed);
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(&handshake::encode(775, "127.0.0.1", 25580, Intent::Login)).await.unwrap();
    stream.write_all(b"after the registry refused").await.unwrap();
    let mut forwarded = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut forwarded)).await;
    // Closed (or reset, with the bytes it did not read) without an answer.
    assert!(
        matches!(read, Ok(Ok(0) | Err(_))) && forwarded.is_empty(),
        "forwarded after the registry refused: {read:?} {forwarded:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn drops_a_refused_player_that_stays_silent() {
    let setup = setup("silent").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    setup.directory.write().unwrap().routes.clear();
    // A server list ping that never sends its status request.
    let mut stream = TcpStream::connect(relay).await.unwrap();
    stream.write_all(&handshake::encode(775, "localhost", 25565, Intent::Status)).await.unwrap();
    let mut rest = Vec::new();
    let read = tokio::time::timeout(handshake::TIMEOUT + Duration::from_secs(2), stream.read_to_end(&mut rest)).await;
    assert!(matches!(read, Ok(Ok(0))), "the relay kept the connection: {read:?}");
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
        // The echo, or why there was none: a refused peer finds its connection closed at whichever step
        // it has reached when the close arrives.
        async move {
            let failed = |error: &dyn std::fmt::Display| error.to_string();
            let connection = endpoint.connect(target, ALPN_PLAY).await.map_err(|e| failed(&e))?;
            let (mut send, mut recv) = connection.open_bi().await.map_err(|e| failed(&e))?;
            let preamble = Preamble {
                client: "198.51.100.1:4000".parse().unwrap(),
                host: "localhost".into(),
                network: "dev".into(),
                handshake: handshake::encode(775, "localhost", 25565, Intent::Login),
            };
            send.write_all(&preamble.encode()).await.map_err(|e| failed(&e))?;
            send.write_all(b"ping!").await.map_err(|e| failed(&e))?;
            let mut echoed = [0; 5];
            tokio::time::timeout(Duration::from_secs(10), recv.read_exact(&mut echoed))
                .await
                .map_err(|_| "no echo within 10 s".to_string())?
                .map_err(|e| failed(&e))?;
            Ok::<_, String>(echoed)
        }
    };

    // An unknown key and an instance of another network (named by no directory of this one) are refused.
    let unknown = stranger("unknown").await;
    assert!(try_session(unknown).await.is_err(), "an unknown key got a session");
    // A key of the same network is admitted, but its preamble's client address is not trusted.
    let sibling = stranger("sibling").await;
    setup.directory.write().unwrap().peers.instances.push(sibling.id().to_string().parse().unwrap());
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(try_session(sibling).await, Ok(*b"ping!"));
    let clients = setup.bridge.clients.lock().unwrap().clone();
    assert!(!clients.iter().any(|client| client.to_string() == "198.51.100.1:4000"), "{clients:?}");
    assert!(clients.iter().any(|client| client.ip().is_unspecified()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forwards_a_loopback_port_to_a_selected_instance() {
    let mut setup = setup("forward").await;
    // A second instance of the network, a proxy, reaches the first through a selector.
    let proxy_bridge = Arc::new(Bridge::default());
    let proxy = start_connector(proxy_bridge, &setup.scratch, "velocity", setup.relay.as_ref().unwrap(), setup.directory.clone()).await;
    {
        let mut recorded = setup.directory.write().unwrap();
        recorded
            .selections
            .insert("stage=lobby".into(), vec![instance(&setup.connector, &[("stage", "lobby")])]);
        recorded.peers.instances.push(proxy.id().to_string().parse().unwrap());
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keeps_players_across_a_network_change() {
    let setup = setup("network-change").await;
    let relay = setup.relay.as_ref().unwrap();
    let mut player = TcpStream::connect(relay.listen).await.unwrap();
    player.write_all(&handshake::encode(775, "localhost", 25565, Intent::Login)).await.unwrap();
    // A player keeps sending, as a client does every tick, while both ends see their network change twice.
    let started = Instant::now();
    let mut changes = 0;
    let mut slowest = Duration::ZERO;
    for tick in 0u32..100 {
        if tick == 30 || tick == 60 {
            tokio::join!(setup.connector.endpoint().network_change(), relay.network_change());
            changes += 1;
        }
        let message = tick.to_be_bytes();
        let sent = Instant::now();
        player.write_all(&message).await.unwrap();
        let mut echoed = [0; 4];
        tokio::time::timeout(Duration::from_secs(5), player.read_exact(&mut echoed))
            .await
            .expect("echo in time")
            .unwrap();
        assert_eq!(echoed, message, "tick {tick}");
        slowest = slowest.max(sent.elapsed());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(changes, 2);
    assert_eq!(setup.connector.sessions(), 1, "the session survived");
    assert_eq!(relay.streams(), 1);
    eprintln!("100 ticks over {:?} with 2 network changes, slowest echo {slowest:?}", started.elapsed());
}
