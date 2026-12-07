//! Relay and connector together, with a fake Minecraft server behind the connector: what a player sends
//! arrives unchanged, many players share one connection, a restarted relay reaches the connector again,
//! only the relay and the network's own instances get in, a join waits while an instance starts, and a login
//! that finds no instance wakes one.

use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

mod common;

use bytes::Bytes;
use common::{Bridge, Flaky, fake_server, instance, scratch, start_connector, start_relay, start_relay_with};
use connect_wire::{
    ALPN_PLAY,
    handshake::{self, Intent},
    login,
    preamble::Preamble,
    varint,
};
use iroh::{Endpoint, RelayMode, endpoint::presets};
use minekube_connector::{
    Connector,
    directory::{BoxFuture, Directory, Instance, Peers, Recorded, Route},
};
use relay::{Relay, hold::Holding};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
};

struct Setup {
    directory: Arc<RwLock<Recorded>>,
    waking: Arc<Waking>,
    relay: Option<Relay>,
    relay_listen: SocketAddr,
    relay_key: PathBuf,
    connector: Arc<Connector>,
    bridge: Arc<Bridge>,
    handshakes: mpsc::UnboundedReceiver<Bytes>,
    scratch: PathBuf,
}

async fn setup(name: &str) -> Setup {
    setup_with(name, Holding::default()).await
}

async fn setup_with(name: &str, holding: Holding) -> Setup {
    let _ = tracing_subscriber::fmt()
        .with_test_writer()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()))
        .try_init();
    let scratch = scratch(name);
    let (server, handshakes) = fake_server().await;
    let directory = Arc::new(RwLock::new(Recorded::default()));
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay_key = scratch.join("relay.key");
    let waking = Arc::new(Waking {
        recorded: directory.clone(),
        asleep: AtomicBool::new(false),
        wakes: AtomicUsize::new(0),
        failing: AtomicBool::new(false),
        lookups: AtomicUsize::new(0),
        slow: AtomicBool::new(false),
    });
    let relay = start_relay_with(waking.clone(), relay_listen, relay_key.clone(), holding).await;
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
                starting: None,
                sleeping: None,
                unavailable: None,
            },
        );
        recorded.peers.relays.push(relay.id.to_string().parse().unwrap());
    }
    Setup {
        directory,
        waking,
        relay: Some(relay),
        relay_listen,
        relay_key,
        connector,
        bridge,
        handshakes,
        scratch,
    }
}

/// The relay's directory: the recorded one, which also counts the lookups that ask to wake an instance and, while
/// the network's instance is `asleep`, starts it on the first, as the API does, taking a moment to answer them. While
/// `failing`, it answers no route, as an API that is down. It counts the other lookups too, and while `slow` takes a
/// moment to answer them as well.
struct Waking {
    recorded: Arc<RwLock<Recorded>>,
    asleep: AtomicBool,
    wakes: AtomicUsize,
    failing: AtomicBool,
    lookups: AtomicUsize,
    slow: AtomicBool,
}

impl Directory for Waking {
    fn route<'a>(&'a self, host: &'a str, wake: bool) -> BoxFuture<'a, anyhow::Result<Option<Route>>> {
        Box::pin(async move {
            if self.failing.load(Ordering::SeqCst) {
                anyhow::bail!("the API is down");
            }
            if !wake {
                self.lookups.fetch_add(1, Ordering::SeqCst);
                if self.slow.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
            }
            if wake {
                self.wakes.fetch_add(1, Ordering::SeqCst);
                if self.asleep.swap(false, Ordering::SeqCst) {
                    let mut recorded = self.recorded.write().unwrap();
                    let route = recorded.routes.get_mut("dev").unwrap();
                    route.starting = Some(true);
                    route.sleeping = None;
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            self.recorded.route(host, wake).await
        })
    }

    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, anyhow::Result<Vec<Instance>>> {
        self.recorded.select(selector)
    }

    fn peers(&self) -> BoxFuture<'_, anyhow::Result<Peers>> {
        self.recorded.peers()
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

    // A login: the handshake arrives as typed (Forge marker included), then every byte after it. Its host is outside
    // the relay's domain, so the default network takes it.
    let mut join = TcpStream::connect(relay).await.unwrap();
    let login = handshake::encode(775, "Dev.Play.Example.\0FML3\0", 25565, Intent::Login);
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tells_a_join_why_the_network_cannot_place_it() {
    let setup = setup("unavailable").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    // The API's reason, when nothing takes players and nothing starts: the network at its quota, or a host that
    // cannot place the instance, is full; one this relay does not know yet gets the plain answer.
    for (reason, answer) in [
        ("OverQuota", "dev is full right now. Try again in a minute."),
        ("Unschedulable", "dev is full right now. Try again in a minute."),
        ("NoHost", "dev has no host to start a server on."),
        ("CrashLoop", "The server of dev keeps crashing."),
        ("NeverJoined", "The server of dev did not start in time."),
        ("Unsupported", "The server of dev cannot run on its host."),
        ("HostLost", "The server of dev lost its host."),
        ("EulaNotAccepted", "its host has not accepted the Minecraft EULA."),
        ("SomethingNew", "No server of dev is reachable right now."),
    ] {
        {
            let mut recorded = setup.directory.write().unwrap();
            let route = recorded.routes.get_mut("dev").unwrap();
            route.instances[0].load.ready = false;
            route.unavailable = Some(reason.to_string());
        }
        // A route nobody asked for since is not cached past a moment.
        tokio::time::sleep(Duration::from_millis(300)).await;
        let refused = refusal(relay, "localhost").await;
        assert!(refused.contains(answer), "{reason}: {refused}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tells_a_held_join_why_its_instance_did_not_start() {
    let mut setup = setup("unavailable-held").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    starting(&setup);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let player = tokio::spawn(join_held(relay, login_start("Steve")));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!player.is_finished(), "the player was answered while the instance was starting");
    // No host could place the instance: the route no longer says starting, and says why.
    {
        let mut recorded = setup.directory.write().unwrap();
        let route = recorded.routes.get_mut("dev").unwrap();
        route.starting = None;
        route.unavailable = Some("Unschedulable".to_string());
    }
    let (answer, _, _) = tokio::time::timeout(Duration::from_secs(15), player).await.expect("answered in time").unwrap();
    assert_eq!(answer.id, 0, "not a disconnect");
    let reason = String::from_utf8_lossy(&answer.raw).to_string();
    assert!(reason.contains("dev is full right now. Try again in a minute."), "{reason}");
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn names_no_reason_of_a_stale_route_while_the_api_is_down() {
    let mut setup = setup("unavailable-stale").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    // A route the relay keeps, as one it joined a player along, that says why the network was unavailable.
    setup.directory.write().unwrap().routes.get_mut("dev").unwrap().unavailable = Some("OverQuota".to_string());
    let start = login_start("Steve");
    let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), join_held(relay, start.clone()))
        .await
        .expect("joined in time");
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    // Its instance is gone and the API down: the stale route is all the relay knows, and its reason may be over.
    setup.connector.stop().await;
    setup.waking.failing.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let refused = refusal(relay, "localhost").await;
    assert!(refused.contains("No server of dev is reachable right now"), "{refused}");
    setup.relay.take().unwrap().stop().await;
}

/// What the relay answers a join for `host`: the reason of its login disconnect.
async fn refusal(relay: SocketAddr, host: &str) -> String {
    let mut stream = TcpStream::connect(relay).await.unwrap();
    stream.write_all(&handshake::encode(775, host, 25565, Intent::Login)).await.unwrap();
    String::from_utf8_lossy(&read_packet(&mut stream).await).to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tells_players_to_try_again_while_the_api_does_not_answer() {
    let scratch = scratch("lookup");
    let directory = Arc::new(Flaky::default());
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = start_relay(directory.clone(), relay_listen, scratch.join("relay.key")).await;
    // The API knows no such network: the address leads nowhere.
    let missing = refusal(relay.listen, "nowhere.localhost").await;
    assert!(missing.contains("does not lead to a Minekube network"), "{missing}");
    // The API does not answer about a host the relay has not cached: nothing says the address is wrong.
    directory.failing.store(true, Ordering::Relaxed);
    let failed = refusal(relay.listen, "unknown.localhost").await;
    assert!(failed.contains("Try again in a moment"), "{failed}");
    assert!(!failed.contains("does not lead"), "{failed}");
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&scratch);
}

/// An API that takes 4 s for every route, and counts how many it is asked for at once.
#[derive(Default)]
struct Slow {
    asking: AtomicUsize,
    most: AtomicUsize,
}

impl Directory for Slow {
    fn route<'a>(&'a self, _host: &'a str, _wake: bool) -> BoxFuture<'a, anyhow::Result<Option<Route>>> {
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
async fn asks_the_api_about_only_so_many_unknown_hosts_at_once() {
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
async fn forwards_past_an_instance_that_does_not_answer_and_while_the_api_does_not() {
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
    // The API stops answering: the proxy keeps forwarding with what it last heard.
    directory.failing.store(true, Ordering::Relaxed);
    echo(b"while the API is down").await;
    // The API answers that this proxy may not select (it left the network): no last answer stands in.
    directory.refusing.store(403, Ordering::Relaxed);
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(&handshake::encode(775, "127.0.0.1", 25580, Intent::Login)).await.unwrap();
    // The proxy may close before these bytes arrive, which fails the write: what counts is that nothing comes back.
    let _ = stream.write_all(b"after the API refused").await;
    let mut forwarded = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut forwarded)).await;
    // Closed (or reset, with the bytes it did not read) without an answer.
    assert!(
        matches!(read, Ok(Ok(0) | Err(_))) && forwarded.is_empty(),
        "forwarded after the API refused: {read:?} {forwarded:?}"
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

/// Makes the network's only instance one that is starting: it takes no players, and the route says so.
fn starting(setup: &Setup) {
    let mut recorded = setup.directory.write().unwrap();
    let route = recorded.routes.get_mut("dev").unwrap();
    route.instances[0].load.ready = false;
    route.starting = Some(true);
}

/// Makes the starting instance ready: it takes players, and the route no longer says starting.
fn started(setup: &Setup) {
    let mut recorded = setup.directory.write().unwrap();
    let route = recorded.routes.get_mut("dev").unwrap();
    route.instances[0].load.ready = true;
    route.starting = None;
}

/// A player who joins and answers each Login Plugin Request "not understood", as a vanilla client does, until a
/// packet that is no query comes; returns that packet, when each query came, and the connection with its reader.
async fn join_held(relay: SocketAddr, start: Vec<u8>) -> (login::Frame, Vec<Instant>, (TcpStream, login::Reader)) {
    let mut stream = TcpStream::connect(relay).await.unwrap();
    stream.write_all(&handshake::encode(775, "localhost", 25565, Intent::Login)).await.unwrap();
    stream.write_all(&start).await.unwrap();
    let mut reader = login::Reader::new(4096);
    let mut queries = Vec::new();
    loop {
        let frame = reader.frame(&mut stream).await.unwrap().expect("the relay closed the connection");
        if frame.id != 4 {
            return (frame, queries, (stream, reader));
        }
        queries.push(Instant::now());
        let mut body = frame.body();
        let message = varint::get(&mut body).unwrap();
        assert_eq!(varint::get_bytes(&mut body, 64).unwrap(), relay::hold::CHANNEL.as_bytes());
        let mut response = Vec::new();
        varint::put(&mut response, login::PLUGIN_RESPONSE);
        varint::put(&mut response, message);
        response.push(0);
        let mut frame = Vec::new();
        varint::put(&mut frame, response.len() as i32);
        frame.extend(response);
        stream.write_all(&frame).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn holds_a_join_until_an_instance_has_started() {
    let mut setup = setup("hold").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    starting(&setup);
    tokio::time::sleep(Duration::from_millis(300)).await;

    // The server list says the network is starting.
    let mut ping = TcpStream::connect(relay).await.unwrap();
    ping.write_all(&handshake::encode(775, "localhost", 25565, Intent::Status)).await.unwrap();
    ping.write_all(&status_request()).await.unwrap();
    let answer = String::from_utf8_lossy(&read_packet(&mut ping).await).to_string();
    assert!(answer.contains("Starting…") && answer.contains(r#""name":"offline""#), "{answer}");

    // A player joins; the instance takes players 25 s later, a time no client's read timeout would outlast alone.
    let start = login_start("Steve");
    let joined = Instant::now();
    let player = tokio::spawn(join_held(relay, start.clone()));
    tokio::time::sleep(Duration::from_secs(25)).await;
    assert!(!player.is_finished(), "the player was answered while the instance was starting");
    started(&setup);
    let (echo, queries, (mut stream, mut reader)) = tokio::time::timeout(Duration::from_secs(10), player).await.expect("joined in time").unwrap();
    let waited = joined.elapsed();
    // The instance saw the handshake and the Login Start, as if the player had just joined: none of the queries' answers.
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    let more = tokio::time::timeout(Duration::from_secs(1), reader.frame(&mut stream)).await;
    assert!(more.is_err(), "the instance got more than the Login Start: {more:?}");
    assert_eq!(
        setup.handshakes.recv().await.unwrap(),
        handshake::encode(775, "localhost", 25565, Intent::Login)
    );
    // A query every 10 s while held.
    assert_eq!(queries.len(), 2, "{queries:?}");
    for (n, at) in queries.iter().enumerate() {
        let after = at.duration_since(joined).as_secs_f64();
        let expected = 10.0 * (n + 1) as f64;
        assert!((after - expected).abs() < 1.5, "query {n} after {after:.1} s");
    }
    assert!(waited < Duration::from_secs(27), "joined {waited:?} after the start");
    eprintln!("held a join for {waited:?}, {} queries", queries.len());
    setup.relay.take().unwrap().stop().await;
}

/// Makes the network's only instance one that takes no players, and nothing says it is starting; `sleeping` says
/// whether it would wake for a login.
fn stopped(setup: &Setup, sleeping: bool) {
    let mut recorded = setup.directory.write().unwrap();
    let route = recorded.routes.get_mut("dev").unwrap();
    route.instances[0].load.ready = false;
    route.starting = None;
    route.sleeping = sleeping.then_some(true);
    setup.waking.asleep.store(sleeping, Ordering::SeqCst);
}

/// Makes the network's only instance one that sleeps until a login wakes it.
fn asleep(setup: &Setup) {
    stopped(setup, true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_login_that_finds_no_instance_wakes_one_and_waits_for_it() {
    let mut setup = setup("wake").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    asleep(&setup);
    tokio::time::sleep(Duration::from_millis(300)).await;

    // A server list's ping wakes nothing.
    let mut ping = TcpStream::connect(relay).await.unwrap();
    ping.write_all(&handshake::encode(775, "localhost", 25565, Intent::Status)).await.unwrap();
    ping.write_all(&status_request()).await.unwrap();
    let _ = read_packet(&mut ping).await;
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 0, "a ping woke the network");

    // A login asks once, past the cache, and is held while the instance starts.
    let start = login_start("Steve");
    let player = tokio::spawn(join_held(relay, start.clone()));
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!player.is_finished(), "the player was answered while the instance was starting");
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1);
    started(&setup);
    let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), player).await.expect("joined in time").unwrap();
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    assert_eq!(
        setup.handshakes.recv().await.unwrap(),
        handshake::encode(775, "localhost", 25565, Intent::Login)
    );
    // A login that finds the instance asks nothing more.
    let (again, _, _) = join_held(relay, start.clone()).await;
    assert_eq!(again.raw.as_ref(), start.as_slice());
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1);
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_login_after_the_instance_went_to_sleep_wakes_it_and_waits_for_it() {
    let mut setup = setup("stale-wake").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    // A player joins and leaves: the relay keeps the route, and a connection to the instance.
    let start = login_start("Steve");
    let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), join_held(relay, start.clone()))
        .await
        .expect("joined in time");
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    let _ = setup.handshakes.recv().await;

    // The instance goes to sleep: its server stops, and the API says a login would wake it. The relay's route, older
    // than a second by the next login, still names the instance.
    setup.connector.stop().await;
    asleep(&setup);
    tokio::time::sleep(Duration::from_millis(1500)).await;

    // The next login is held while the instance wakes, rather than told it cannot reach it. The relay saw the
    // instance's connection close, so it asks to wake it at once, rather than after a wait to reach it.
    let player = tokio::spawn(join_held(relay, start.clone()));
    let asked = Instant::now();
    while setup.waking.wakes.load(Ordering::SeqCst) == 0 && asked.elapsed() < Duration::from_secs(2) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1, "no wake within 2 s");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!player.is_finished(), "the login was answered rather than held while the instance woke");
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1);

    // The instance starts again with its key, as a server on its volume does, and takes the held player.
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(*setup.bridge.server.get().unwrap()).unwrap();
    let connector = start_connector(bridge.clone(), &setup.scratch, "paper", setup.relay.as_ref().unwrap(), setup.directory.clone()).await;
    bridge.connector.set(connector.clone()).map_err(|_| ()).unwrap();
    {
        let mut recorded = setup.directory.write().unwrap();
        let route = recorded.routes.get_mut("dev").unwrap();
        route.instances = vec![instance(&connector, &[("stage", "lobby")])];
        route.starting = None;
    }
    let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), player).await.expect("joined in time").unwrap();
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    connector.stop().await;
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn logins_at_once_after_the_instance_went_to_sleep_ask_the_api_again_once() {
    let mut setup = setup("stale-many").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    let start = login_start("Steve");
    let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), join_held(relay, start.clone()))
        .await
        .expect("joined in time");
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    let _ = setup.handshakes.recv().await;

    // The instance goes to sleep, and the API takes a moment for every route, so the renewal of the relay's stale one
    // is still out when the logins come.
    setup.connector.stop().await;
    asleep(&setup);
    setup.waking.slow.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    setup.waking.lookups.store(0, Ordering::SeqCst);

    // Five logins at once find the instance gone: one renewal and one fresh lookup for them all, then one wake.
    let players: Vec<_> = (0..5).map(|_| tokio::spawn(join_held(relay, start.clone()))).collect();
    let asked = Instant::now();
    while setup.waking.wakes.load(Ordering::SeqCst) == 0 && asked.elapsed() < Duration::from_secs(3) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(setup.waking.lookups.load(Ordering::SeqCst), 2, "lookups before the wake");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1);

    // The instance starts again with its key and takes them all.
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(*setup.bridge.server.get().unwrap()).unwrap();
    let connector = start_connector(bridge.clone(), &setup.scratch, "paper", setup.relay.as_ref().unwrap(), setup.directory.clone()).await;
    bridge.connector.set(connector.clone()).map_err(|_| ()).unwrap();
    {
        let mut recorded = setup.directory.write().unwrap();
        let route = recorded.routes.get_mut("dev").unwrap();
        route.instances = vec![instance(&connector, &[("stage", "lobby")])];
        route.starting = None;
    }
    for player in players {
        let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), player).await.expect("joined in time").unwrap();
        assert_eq!(echo.raw.as_ref(), start.as_slice());
    }
    connector.stop().await;
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_login_reaches_an_instance_that_restarted_with_its_key_while_the_api_is_down() {
    let mut setup = setup("stale-outage").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    let start = login_start("Steve");
    let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), join_held(relay, start.clone()))
        .await
        .expect("joined in time");
    assert_eq!(echo.raw.as_ref(), start.as_slice());
    let _ = setup.handshakes.recv().await;

    // The instance restarts with the same key, which closes the relay's connection to it, and the API goes down. The
    // relay's route, older than a second by the next login, is all it knows.
    setup.connector.stop().await;
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(*setup.bridge.server.get().unwrap()).unwrap();
    let connector = start_connector(bridge.clone(), &setup.scratch, "paper", setup.relay.as_ref().unwrap(), setup.directory.clone()).await;
    bridge.connector.set(connector.clone()).map_err(|_| ()).unwrap();
    assert_eq!(connector.id(), setup.connector.id());
    setup.waking.failing.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(1500)).await;

    // The next login gets in along the route it has, and the one after it too.
    for _ in 0..2 {
        let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), join_held(relay, start.clone()))
            .await
            .expect("joined in time");
        assert_eq!(echo.raw.as_ref(), start.as_slice());
    }
    connector.stop().await;
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_login_asks_to_wake_only_a_route_that_says_sleeping_and_one_at_a_time() {
    let mut setup = setup("wake-once").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    // Nothing takes players and nothing would wake: logins hear so, and the relay asks nothing past its cache.
    stopped(&setup, false);
    tokio::time::sleep(Duration::from_millis(300)).await;
    for _ in 0..3 {
        let (refused, _, _) = join_held(relay, login_start("Steve")).await;
        assert_eq!(refused.id, 0, "a login that nothing would wake was not refused");
    }
    assert_eq!(
        setup.waking.wakes.load(Ordering::SeqCst),
        0,
        "a login asked to wake what says it does not sleep"
    );

    // Asleep: the server list says a join starts it, and its ping wakes nothing.
    asleep(&setup);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut ping = TcpStream::connect(relay).await.unwrap();
    ping.write_all(&handshake::encode(775, "localhost", 25565, Intent::Status)).await.unwrap();
    ping.write_all(&status_request()).await.unwrap();
    let answer = String::from_utf8_lossy(&read_packet(&mut ping).await).to_string();
    assert!(
        answer.contains("Asleep. Join to start it") && answer.contains(r#""name":"offline""#),
        "{answer}"
    );
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 0, "a server list ping asked to wake");

    // Logins at once ask once, all are held, and all join once it started.
    let start = login_start("Alex");
    let players: Vec<_> = (0..5).map(|_| tokio::spawn(join_held(relay, start.clone()))).collect();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1, "logins at once asked more than once");
    started(&setup);
    for player in players {
        let (echo, _, _) = tokio::time::timeout(Duration::from_secs(15), player).await.expect("joined in time").unwrap();
        assert_eq!(echo.raw.as_ref(), start.as_slice());
    }
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn logins_at_once_take_one_wake_that_starts_nothing_and_never_ask_one_after_another() {
    let mut setup = setup("wake-refused").await;
    let relay = setup.relay.as_ref().unwrap().listen;
    // The route says one would wake, but asked to, nothing starts, as when the network may not run more by then.
    stopped(&setup, true);
    setup.waking.asleep.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let start = Instant::now();
    let players: Vec<_> = (0..5).map(|_| tokio::spawn(join_held(relay, login_start("Alex")))).collect();
    for player in players {
        let (refused, _, _) = tokio::time::timeout(Duration::from_secs(5), player).await.expect("answered in time").unwrap();
        assert_eq!(refused.id, 0, "a login was not refused");
    }
    // One wake of 300 ms for all of them, not one after another.
    assert_eq!(setup.waking.wakes.load(Ordering::SeqCst), 1);
    assert!(
        start.elapsed() < Duration::from_millis(1_000),
        "logins waited one after another: {:?}",
        start.elapsed()
    );
    setup.relay.take().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn holds_so_many_joins_for_so_long() {
    let setup = setup_with(
        "hold-limits",
        Holding {
            deadline: Duration::from_secs(3),
            per_network: 1,
            ..Holding::default()
        },
    )
    .await;
    let relay = setup.relay.as_ref().unwrap().listen;
    starting(&setup);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let start = login_start("Steve");
    let first = tokio::spawn(join_held(relay, start.clone()));
    tokio::time::sleep(Duration::from_millis(500)).await;
    // One player waits already: the next one hears to try again.
    let (busy, _, _) = join_held(relay, start).await;
    assert_eq!(busy.id, 0);
    assert!(String::from_utf8_lossy(busy.body()).contains("Too many players are waiting for dev"));
    // The first hears at the deadline that the network did not start.
    let (late, queries, _) = first.await.unwrap();
    assert_eq!(late.id, 0);
    assert!(String::from_utf8_lossy(late.body()).contains("dev did not start in time"), "{late:?}");
    assert!(queries.is_empty());
}
