//! The network boundary, against the real registry (`apps/registry` in workerd): new instances
//! wait to be claimed, the relay routes by host through the registry, and an instance admits only
//! Minekube relays and instances of its own network.
//!
//! Needs a running registry: `mk registry`, then `MINEKUBE_REGISTRY=http://localhost:4776 cargo test -p relay
//! --test registry` (the tokens default to the local registry's, as in `mk`). Skipped without.

mod common;

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use common::{Bridge, fake_server, scratch};
use connect_wire::{
    ALPN_PLAY,
    handshake::{self, Intent},
    preamble::Preamble,
    registry::{Instance, RelayInfo},
};
use iroh::Endpoint;
use minekube_connector::{Config, Connector, Directory, DirectoryConfig, key, registry};
use relay::Relay;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

struct Registry {
    url: String,
    relay_token: String,
    dev_token: String,
    http: reqwest::Client,
}

impl Registry {
    fn from_env() -> Option<Self> {
        let url = std::env::var("MINEKUBE_REGISTRY").ok()?;
        Some(Self {
            url,
            relay_token: std::env::var("MINEKUBE_RELAY_TOKEN").unwrap_or_else(|_| "dev-relay-token".into()),
            dev_token: std::env::var("MINEKUBE_DEV_TOKEN").unwrap_or_else(|_| "dev-token".into()),
            http: minekube_connector::registry::http(),
        })
    }

    async fn claim(&self, code: &str, network: &str) -> reqwest::StatusCode {
        let body = serde_json::json!({ "code": code, "network": network });
        let response = self
            .http
            .post(format!("{}/v1/claims", self.url))
            .bearer_auth(&self.dev_token)
            .json(&body)
            .send()
            .await
            .unwrap();
        response.status()
    }

    async fn status(&self, request: reqwest::RequestBuilder) -> u16 {
        request.send().await.unwrap().status().as_u16()
    }
}

/// An instance with a fake server behind it, in the registry from the start.
async fn instance(
    dir: &std::path::Path,
    name: &str,
    registry: &Registry,
    relay: &Relay,
    labels: &[(&str, &str)],
    servers: &[(&str, &str)],
) -> (Arc<Connector>, Arc<Bridge>) {
    let (server, _) = fake_server().await;
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(server).unwrap();
    let pairs = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<BTreeMap<_, _>>();
    let config = Config {
        key: dir.join(format!("{name}.key")),
        network: None,
        relays: vec![relay.relay_url.to_string()],
        labels: pairs(labels),
        directory: DirectoryConfig::Registry(registry.url.clone()),
        servers: pairs(servers),
        platform: "test".into(),
        version: "1".into(),
    };
    let connector = Arc::new(Connector::start(config, bridge.clone()).await.unwrap());
    bridge.connector.set(connector.clone()).map_err(|_| ()).unwrap();
    tokio::time::timeout(Duration::from_secs(10), connector.online()).await.expect("online");
    (connector, bridge)
}

async fn eventually<T>(what: &str, mut check: impl AsyncFnMut() -> Option<T>) -> T {
    for _ in 0..100 {
        if let Some(value) = check().await {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{what} did not happen within 10 s");
}

async fn claim(registry: &Registry, connector: &Connector, network: &str) {
    let code = eventually("a claim code", async || connector.claim_code()).await;
    assert_eq!(registry.claim(&code, network).await, reqwest::StatusCode::OK);
    eventually("joining the network", async || (connector.network().as_deref() == Some(network)).then_some(())).await;
}

/// Sends a login and some bytes; `Some` with the echo when the fake server behind answered.
async fn play(mut stream: TcpStream, host: &str) -> Option<Vec<u8>> {
    stream.write_all(&handshake::encode(775, host, 25565, Intent::Login)).await.ok()?;
    stream.write_all(b"hello through").await.ok()?;
    let mut echoed = vec![0; 13];
    tokio::time::timeout(Duration::from_secs(10), stream.read_exact(&mut echoed)).await.ok()?.ok()?;
    Some(echoed)
}

/// Opens a player stream from `from` straight to `to`, past the relay; `true` when it got through.
async fn dial(from: &Endpoint, to: &Connector, network: &str) -> bool {
    let attempt = async {
        let connection = from.connect(to.addr(), ALPN_PLAY).await.ok()?;
        let (mut send, mut recv) = connection.open_bi().await.ok()?;
        let preamble = Preamble {
            client: "198.51.100.1:4000".parse().unwrap(),
            host: String::new(),
            network: network.into(),
            handshake: handshake::encode(775, "localhost", 25565, Intent::Login),
        };
        send.write_all(&preamble.encode()).await.ok()?;
        send.write_all(b"ping!").await.ok()?;
        let mut echoed = [0; 5];
        recv.read_exact(&mut echoed).await.ok()?;
        Some(echoed)
    };
    matches!(tokio::time::timeout(Duration::from_secs(10), attempt).await, Ok(Some(echo)) if &echo == b"ping!")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn admits_relays_and_its_network_only() {
    let Some(registry) = Registry::from_env() else {
        eprintln!("skipped: no MINEKUBE_REGISTRY");
        return;
    };
    let dir = scratch("registry");
    // Fresh names: the registry keeps its state between runs.
    let run = std::process::id();
    let (alpha, beta) = (format!("alpha-{run}"), format!("beta-{run}"));

    let client = Arc::new(registry::RelayClient::new(registry.url.parse().unwrap(), registry.relay_token.clone(), None));
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = Relay::start(relay::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_listen,
        relay_url: None,
        key: dir.join("relay.key"),
        directory: client.clone(),
        domain: "localhost".into(),
        default_network: None,
    })
    .await
    .unwrap();
    let info = RelayInfo {
        id: relay.id.to_string().parse().unwrap(),
        url: relay.relay_url.to_string(),
        region: "test".into(),
    };
    client.announce(&info).await.unwrap();

    let lobby = [("stage", "lobby"), ("minekube.com/entry", "true")];
    let ((server, server_bridge), (proxy, _), (outsider, _), (stray, _)) = tokio::join!(
        instance(&dir, "server", &registry, &relay, &lobby, &[]),
        instance(&dir, "proxy", &registry, &relay, &[], &[("lobby", "stage=lobby")]),
        instance(&dir, "outsider", &registry, &relay, &[("stage", "lobby")], &[]),
        instance(&dir, "stray", &registry, &relay, &[], &[]),
    );
    claim(&registry, &server, &alpha).await;
    claim(&registry, &proxy, &alpha).await;
    claim(&registry, &outsider, &beta).await;
    // An unclaimed instance has a code and no network.
    let code = eventually("a claim code", async || stray.claim_code()).await;
    assert_eq!(stray.network(), None);
    assert_eq!(registry.claim("NOTACODE", &alpha).await, reqwest::StatusCode::NOT_FOUND);

    // The registry routes the network's address to its entry, with the labels it sets itself.
    let host = format!("{alpha}.localhost");
    let route = eventually("a route", async || {
        client.route(&host).await.ok().flatten().filter(|route| !route.instances.is_empty())
    })
    .await;
    let entry: &Instance = &route.instances[0];
    assert_eq!((route.instances.len(), entry.id.as_str()), (1, server.id().to_string().as_str()));
    assert_eq!(entry.labels.get("minekube.com/platform").map(String::as_str), Some("test"));
    assert_eq!(entry.labels.get("minekube.com/region").map(String::as_str), Some("test"));

    // A player through the relay reaches the server, which trusts the relay's word on the address.
    let echoed = play(TcpStream::connect(relay.listen).await.unwrap(), &host).await;
    assert_eq!(echoed.as_deref(), Some(&b"hello through"[..]), "a player through the relay");
    assert!(server_bridge.clients.lock().unwrap().iter().any(|client| client.ip().is_loopback()));

    // The proxy of the same network reaches it by selector, but its word on the address is dropped.
    let port = proxy.servers()[0].1;
    let echoed = play(TcpStream::connect(("127.0.0.1", port)).await.unwrap(), "lobby").await;
    assert_eq!(echoed.as_deref(), Some(&b"hello through"[..]), "the proxy of the same network");
    assert!(server_bridge.clients.lock().unwrap().iter().any(|client| client.ip().is_unspecified()));

    // An instance of another network sees only its own network, and is refused when it dials anyway.
    let outsider_key = key::load_or_create(&dir.join("outsider.key")).unwrap();
    let selected: Vec<Instance> = registry::InstanceClient::new(registry.url.parse().unwrap(), outsider_key)
        .select("stage=lobby")
        .await
        .unwrap();
    assert_eq!(
        selected.iter().map(|instance| instance.id.to_string()).collect::<Vec<_>>(),
        vec![outsider.id().to_string()]
    );
    assert!(!dial(outsider.endpoint(), &server, &alpha).await, "an instance of another network got in");
    // So is an instance in no network, and a key the registry has never seen.
    assert!(!dial(stray.endpoint(), &server, &alpha).await, "an unclaimed instance got in");
    let unknown = Endpoint::builder(iroh::endpoint::presets::Minimal)
        .relay_mode(iroh::RelayMode::custom([relay.relay_url.clone()]))
        .bind()
        .await
        .unwrap();
    assert!(!dial(&unknown, &server, &alpha).await, "an unknown key got in");
    // The sibling of the same network gets in the same way.
    assert!(dial(proxy.endpoint(), &server, &alpha).await, "the proxy of the same network was refused");

    // The server restarts under a new key: once claimed, the proxy reaches it by the same selector, unchanged.
    server.stop().await;
    let (restarted, _) = instance(&dir, "restarted", &registry, &relay, &lobby, &[]).await;
    claim(&registry, &restarted, &alpha).await;
    let selected = eventually("the old server offline", async || {
        let route = client.route(&host).await.ok().flatten()?;
        (route.instances.len() == 1).then_some(route.instances[0].id.to_string())
    })
    .await;
    assert_eq!(selected, restarted.id().to_string());
    let echoed = play(TcpStream::connect(("127.0.0.1", port)).await.unwrap(), "lobby").await;
    assert_eq!(echoed.as_deref(), Some(&b"hello through"[..]), "the proxy after the server's restart");

    // Relays need the token, instances their signature, and an unclaimed instance gets nothing.
    let route_url = format!("{}/v1/route?host={host}", registry.url);
    assert_eq!(registry.status(registry.http.get(&route_url)).await, 401);
    assert_eq!(registry.status(registry.http.get(&route_url).bearer_auth("wrong")).await, 401);
    assert_eq!(registry.status(registry.http.get(format!("{}/v1/peers", registry.url))).await, 401);
    let stray_key = key::load_or_create(&dir.join("stray.key")).unwrap();
    let mut unclaimed = registry.http.get(format!("{}/v1/peers", registry.url));
    for (name, value) in registry::proof(&stray_key) {
        unclaimed = unclaimed.header(name, value);
    }
    assert_eq!(registry.status(unclaimed).await, 403);
    // Its code still works afterwards.
    assert_eq!(registry.claim(&code, &beta).await, reqwest::StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_moved_to_another_network_leaves_the_old_one() {
    let Some(registry) = Registry::from_env() else {
        eprintln!("skipped: no MINEKUBE_REGISTRY");
        return;
    };
    let dir = scratch("registry-move");
    let run = std::process::id();
    let (alpha, beta) = (format!("from-{run}"), format!("to-{run}"));
    let client = Arc::new(registry::RelayClient::new(registry.url.parse().unwrap(), registry.relay_token.clone(), None));
    // Its own statement: a listener made inside the call would hold the port until the call returns.
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = Relay::start(relay::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_listen,
        relay_url: None,
        key: dir.join("relay.key"),
        directory: client.clone(),
        domain: "localhost".into(),
        default_network: None,
    })
    .await
    .unwrap();

    let ((server, _), (mover, _)) = tokio::join!(
        instance(&dir, "server", &registry, &relay, &[("stage", "lobby")], &[]),
        instance(&dir, "mover", &registry, &relay, &[("stage", "lobby")], &[]),
    );
    claim(&registry, &server, &alpha).await;
    claim(&registry, &mover, &alpha).await;
    let server_key = key::load_or_create(&dir.join("server.key")).unwrap();
    let peers = async || -> Vec<String> {
        let mut request = registry.http.get(format!("{}/v1/peers", registry.url));
        for (name, value) in registry::proof(&server_key) {
            request = request.header(name, value);
        }
        let peers: connect_wire::registry::Peers = request.send().await.unwrap().json().await.unwrap();
        peers.instances.iter().map(|id| id.to_string()).collect()
    };
    let listed = async |network: &str| -> Vec<String> {
        let instances: Vec<Instance> = registry
            .http
            .get(format!("{}/v1/instances?network={network}", registry.url))
            .bearer_auth(&registry.dev_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        instances.iter().map(|instance| instance.id.to_string()).collect()
    };
    let mover_id = mover.id().to_string();
    eventually("both in the old network", async || (peers().await.len() == 2).then_some(())).await;
    assert!(listed(&alpha).await.contains(&mover_id));

    // `mk` admits the key into another network: it joins that one and is gone from the old one.
    let admitted = registry
        .http
        .post(format!("{}/v1/admissions", registry.url))
        .bearer_auth(&registry.dev_token)
        .json(&serde_json::json!({ "id": mover_id, "network": beta }))
        .send()
        .await
        .unwrap();
    assert_eq!(admitted.status(), reqwest::StatusCode::OK);
    eventually("joining the new network", async || {
        (mover.network().as_deref() == Some(beta.as_str())).then_some(())
    })
    .await;
    assert_eq!(peers().await, vec![server.id().to_string()], "still a peer of the old network");
    assert!(!listed(&alpha).await.contains(&mover_id), "still listed in the old network");
    assert!(listed(&beta).await.contains(&mover_id));
    assert!(!dial(mover.endpoint(), &server, &alpha).await, "a key of another network got into the old one");
}
