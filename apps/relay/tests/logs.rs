//! What the relay and the connector write about players, read from their log: a server is blamed for silence only
//! once the player has said something past the handshake, at most once a minute per instance, and the player's
//! address stays out of every line an operator sees by default.

use std::{
    io::Write,
    net::SocketAddr,
    sync::{Arc, Mutex, atomic::Ordering},
    time::Duration,
};

mod common;

use common::{Bridge, Flaky, fake_server, instance, scratch, start_connector, start_relay};
use connect_wire::{
    handshake::{self, Intent},
    varint,
};
use minekube_connector::directory::Route;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

/// Every line written at the relay's default level, info.
#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl Write for Lines {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Lines {
    fn matching(&self, needles: &[&str]) -> Vec<String> {
        let text = String::from_utf8_lossy(&self.0.lock().unwrap()).to_string();
        text.lines()
            .filter(|line| needles.iter().all(|needle| line.contains(needle)))
            .map(str::to_owned)
            .collect()
    }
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

/// A player at `relay` for `host`: the handshake, then a Login Start unless `bare`.
async fn player(relay: SocketAddr, host: &str, bare: bool) -> TcpStream {
    let mut stream = TcpStream::connect(relay).await.unwrap();
    stream.write_all(&handshake::encode(775, host, 25565, Intent::Login)).await.unwrap();
    if !bare {
        stream.write_all(&login_start("Steve")).await.unwrap();
    }
    stream
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn blames_only_servers_that_leave_a_speaking_player_unanswered() {
    let lines = Lines::default();
    let writer = lines.clone();
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .with_env_filter("info,iroh=warn,iroh_relay=warn,noq=warn,noq_proto=warn")
        .init();
    let scratch = scratch("logs");
    let (server, _handshakes) = fake_server().await;
    let directory = Arc::new(Flaky::default());
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = start_relay(directory.clone(), relay_listen, scratch.join("relay.key")).await;
    // `localhost` reaches a server that answers, `hung.localhost` one that takes players and never answers.
    let answering = Arc::new(Bridge::default());
    answering.server.set(server).unwrap();
    let echo = start_connector(answering.clone(), &scratch, "echo", &relay, directory.clone()).await;
    answering.connector.set(echo.clone()).map_err(|_| ()).unwrap();
    let silent = Arc::new(Bridge::default());
    silent.mute.store(true, Ordering::Relaxed);
    let hung = start_connector(silent.clone(), &scratch, "hung", &relay, directory.clone()).await;
    silent.connector.set(hung.clone()).map_err(|_| ()).unwrap();
    // `crash.localhost` reaches a server that answers, and then its connector stops.
    let crashing = Arc::new(Bridge::default());
    crashing.server.set(server).unwrap();
    let crash = start_connector(crashing.clone(), &scratch, "crash", &relay, directory.clone()).await;
    crashing.connector.set(crash.clone()).map_err(|_| ()).unwrap();
    {
        let mut recorded = directory.recorded.write().unwrap();
        let route = |connector| Route {
            network: "dev".parse().unwrap(),
            instances: vec![instance(connector, &[])],
            starting: None,
            sleeping: None,
            unavailable: None,
        };
        recorded.routes.insert("dev".into(), route(&echo));
        recorded.routes.insert("hung.localhost".into(), route(&hung));
        recorded.routes.insert("crash.localhost".into(), route(&crash));
        recorded.peers.relays.push(relay.id.to_string().parse().unwrap());
    }
    let (echo_id, hung_id, crash_id) = (echo.id().to_string(), hung.id().to_string(), crash.id().to_string());

    // A scanner: a bare handshake, then nothing. No server answers that.
    let scanner = player(relay.listen, "localhost", true).await;
    // One that sends a bare handshake and resets the connection, before any server could answer.
    let resetting = player(relay.listen, "localhost", true).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let reset_scanner = resetting.local_addr().unwrap();
    resetting.set_zero_linger().unwrap();
    drop(resetting);
    // A player who joins and leaves.
    let mut joined = player(relay.listen, "localhost", false).await;
    let mut echoed = vec![0; login_start("Steve").len()];
    joined.read_exact(&mut echoed).await.unwrap();
    let left = joined.local_addr().unwrap();
    drop(joined);
    // One who quits by closing the game: the connection ends with a reset, after the server answered.
    let mut quit = player(relay.listen, "localhost", false).await;
    quit.read_exact(&mut echoed).await.unwrap();
    let reset = quit.local_addr().unwrap();
    quit.set_zero_linger().unwrap();
    drop(quit);
    // A player whose server answers, and whose instance then goes away mid-play.
    let mut playing = player(relay.listen, "crash.localhost", false).await;
    playing.read_exact(&mut echoed).await.unwrap();
    crash.stop().await;
    // Two players who join it after: no stream opens to it.
    let late = [
        tokio::spawn(player(relay.listen, "crash.localhost", false)),
        tokio::spawn(player(relay.listen, "crash.localhost", false)),
    ];
    // Two players who log in to the server that hangs.
    let stuck = [
        player(relay.listen, "hung.localhost", false).await,
        player(relay.listen, "hung.localhost", false).await,
    ];

    tokio::time::sleep(Duration::from_secs(12)).await;
    let mut addresses = vec![scanner.local_addr().unwrap(), left, reset, reset_scanner, playing.local_addr().unwrap()];
    for late in late {
        addresses.push(late.await.unwrap().local_addr().unwrap());
    }
    // Three players for hosts the relay has not cached while the API is down.
    directory.failing.store(true, Ordering::Relaxed);
    for host in ["one.localhost", "two.localhost", "three.localhost"] {
        let mut refused = player(relay.listen, host, false).await;
        addresses.push(refused.local_addr().unwrap());
        let _ = tokio::time::timeout(Duration::from_secs(5), refused.read_to_end(&mut Vec::new())).await;
    }
    addresses.extend(stuck.iter().map(|stream| stream.local_addr().unwrap()));
    drop(stuck);
    drop(scanner);
    tokio::time::sleep(Duration::from_secs(1)).await;

    let unanswered = |instance: &str| lines.matching(&["WARN", "instance has not answered", instance]);
    assert!(
        unanswered(&echo_id).is_empty(),
        "blamed the server for a bare handshake: {:?}",
        unanswered(&echo_id)
    );
    // One warning about the hung instance; the second player's is held back.
    assert_eq!(unanswered(&hung_id).len(), 1, "{:?}", unanswered(&hung_id));
    let platform = lines.matching(&["WARN", "the platform has not answered"]);
    assert_eq!(platform.len(), 1, "{platform:?}");
    assert!(platform[0].contains("hung.localhost"), "{platform:?}");
    // The players the hung instance never answered left without a byte back: one line says so.
    let cut_short = lines.matching(&["INFO", "without an answer", &hung_id]);
    assert_eq!(cut_short.len(), 1, "{cut_short:?}");
    let normal = lines.matching(&["INFO", "left", &echo_id]);
    assert!(normal.is_empty(), "a join the server answered, or a scanner, got a line: {normal:?}");
    // The instance that went away mid-play: its player's end gets a line, as the instance failed, not the player.
    let crashed = lines.matching(&["INFO", "left", &crash_id]);
    assert_eq!(crashed.len(), 1, "{crashed:?}");
    // The players who came after: one warning for both.
    let unopened = lines.matching(&["WARN", "opening a stream", &crash_id]);
    assert_eq!(unopened.len(), 1, "{unopened:?}");
    // The API being down: one warning for the three lookups.
    let lookups = lines.matching(&["WARN", "looking up the route failed"]);
    assert_eq!(lookups.len(), 1, "{lookups:?}");
    for address in addresses {
        let named = lines.matching(&[&address.to_string()]);
        assert!(named.is_empty(), "a line names a player's address: {named:?}");
    }
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&scratch);
}
