//! The network boundary, against the real registry (`apps/registry` in workerd): new instances
//! wait to be claimed, the relay routes by host through the registry, and an instance admits only
//! Minekube relays and instances of its own network. Servers join with a token a trust rule covers, and a
//! network's OpenID key set lists its instances' keys.
//!
//! Needs a running registry: `mk registry`, then `MINEKUBE_REGISTRY=http://localhost:4776 cargo test -p relay
//! --test registry`. The tests make their relay and admin tokens with `mk`'s key, which the local registry trusts
//! (`.dev/operator.json` in the checkout, or MINEKUBE_OPERATOR_KEY). Skipped without a registry.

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
use minekube_connector::{Config, Connector, Directory, DirectoryConfig, JoinConfig, key, registry};
use relay::Relay;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

struct Registry {
    url: String,
    /// `mk`'s key, the local registry's operator.
    operator: Issuer,
    /// A file with a relay token, as a relay reads it.
    relay_token: std::path::PathBuf,
    http: reqwest::Client,
}

impl Registry {
    fn from_env() -> Option<Self> {
        let url = std::env::var("MINEKUBE_REGISTRY").ok()?;
        let key = std::env::var("MINEKUBE_OPERATOR_KEY").unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../../.dev/operator.json").into());
        let operator = Issuer::operator(&key);
        let relay_token = scratch("registry-operator").join("relay.token");
        std::fs::write(&relay_token, operator.token("relay", &url)).unwrap();
        Some(Self {
            url,
            operator,
            relay_token,
            http: minekube_connector::registry::http(),
        })
    }

    async fn claim(&self, code: &str, network: &str) -> reqwest::StatusCode {
        let body = serde_json::json!({ "code": code, "network": network });
        let response = self
            .http
            .post(format!("{}/v1/claims", self.url))
            .bearer_auth(self.admin())
            .json(&body)
            .send()
            .await
            .unwrap();
        response.status()
    }

    /// An admin token, good for five minutes.
    fn admin(&self) -> String {
        self.operator.token("admin", &self.url)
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
    joining(dir, name, registry, relay, labels, servers, None).await
}

/// An instance that joins with the token in `join`'s file, if any.
async fn joining(
    dir: &std::path::Path,
    name: &str,
    registry: &Registry,
    relay: &Relay,
    labels: &[(&str, &str)],
    servers: &[(&str, &str)],
    join: Option<JoinConfig>,
) -> (Arc<Connector>, Arc<Bridge>) {
    let (server, _) = fake_server().await;
    let bridge = Arc::new(Bridge::default());
    bridge.server.set(server).unwrap();
    let pairs = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<BTreeMap<_, _>>();
    let config = Config {
        key: dir.join(format!("{name}.key")),
        network: None,
        join,
        relays: vec![relay.relay_url.to_string()],
        labels: pairs(labels),
        directory: DirectoryConfig::Registry(registry.url.clone()),
        servers: pairs(servers),
        // As a Paper server, so the network's game bundles are its own.
        platform: "paper".into(),
        version: "1".into(),
        bundles: Some(dir.join(format!("{name}-bundles"))),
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
        tls: None,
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
    assert_eq!(entry.labels.get("minekube.com/platform").map(String::as_str), Some("paper"));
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
        tls: None,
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
            .bearer_auth(registry.admin())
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
        .bearer_auth(registry.admin())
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

/// A token issuer outside Minekube (a cluster's service accounts, a CI system): an Ed25519 key and its JWK.
struct Issuer {
    url: String,
    kid: &'static str,
    key: iroh::SecretKey,
}

impl Issuer {
    fn new(url: &str) -> Self {
        Self {
            url: url.into(),
            kid: "issuer-1",
            key: iroh::SecretKey::generate(),
        }
    }

    /// `mk`'s key (`operator.json`, an Ed25519 key pair as JWKs) and issuer.
    fn operator(file: &str) -> Self {
        let text = std::fs::read_to_string(file).unwrap_or_else(|error| panic!("{file}: {error}; start the registry with `mk registry` first"));
        let pair: serde_json::Value = serde_json::from_str(&text).unwrap();
        let seed = data_encoding::BASE64URL_NOPAD
            .decode(pair["privateKey"]["d"].as_str().unwrap().as_bytes())
            .unwrap();
        Self {
            url: "https://mk.localhost".into(),
            kid: "mk",
            key: iroh::SecretKey::from_bytes(&seed.try_into().unwrap()),
        }
    }

    fn jwk(&self) -> serde_json::Value {
        let x = data_encoding::BASE64URL_NOPAD.encode(self.key.public().as_bytes());
        serde_json::json!({ "kty": "OKP", "crv": "Ed25519", "x": x, "kid": self.kid, "alg": "EdDSA", "use": "sig" })
    }

    /// A compact JWT for `subject` and `audience`, good for five minutes.
    fn token(&self, subject: &str, audience: &str) -> String {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        let part = |value: serde_json::Value| data_encoding::BASE64URL_NOPAD.encode(value.to_string().as_bytes());
        let header = part(serde_json::json!({ "alg": "EdDSA", "typ": "JWT", "kid": self.kid }));
        let claims = part(serde_json::json!({ "iss": self.url, "sub": subject, "aud": audience, "iat": now, "exp": now + 300 }));
        let signature = self.key.sign(format!("{header}.{claims}").as_bytes());
        format!("{header}.{claims}.{}", data_encoding::BASE64URL_NOPAD.encode(&signature.to_bytes()))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn joins_with_a_token_a_trust_rule_covers() {
    let Some(registry) = Registry::from_env() else {
        eprintln!("skipped: no MINEKUBE_REGISTRY");
        return;
    };
    let dir = scratch("registry-join");
    let network = format!("federated-{}", std::process::id());
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let client = Arc::new(registry::RelayClient::new(registry.url.parse().unwrap(), registry.relay_token.clone(), None));
    let relay = Relay::start(relay::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_listen,
        relay_url: None,
        key: dir.join("relay.key"),
        directory: client,
        domain: "localhost".into(),
        default_network: None,
        tls: None,
    })
    .await
    .unwrap();

    // The network trusts the CI system's tokens for its own audience, for one organization's repositories.
    let issuer = Issuer::new("https://ci.example");
    let rule = serde_json::json!({
        "issuer": issuer.url, "audience": "minekube", "subject": "repo:acme/", "match": "prefix",
        "jwks": { "keys": [issuer.jwk()] },
    });
    let trust_url = format!("{}/v1/trust", registry.url);
    let trusted = registry
        .http
        .post(&trust_url)
        .bearer_auth(registry.admin())
        .json(&serde_json::json!({ "network": network, "rule": rule }));
    assert_eq!(registry.status(trusted).await, 204);
    assert_eq!(
        registry
            .status(registry.http.post(&trust_url).json(&serde_json::json!({ "network": network, "rule": rule })))
            .await,
        401
    );
    let rules: Vec<serde_json::Value> = registry
        .http
        .get(format!("{trust_url}?network={network}"))
        .bearer_auth(registry.admin())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rules.len(), 1);

    let join = |name: &str, subject: &str, audience: &str| {
        let token = dir.join(format!("{name}.token"));
        std::fs::write(&token, format!("{}\n", issuer.token(subject, audience))).unwrap();
        Some(JoinConfig {
            network: network.clone(),
            token,
        })
    };
    let ((server, _), (stranger, _), (elsewhere, _), (forged, _)) = tokio::join!(
        joining(
            &dir,
            "server",
            &registry,
            &relay,
            &[],
            &[],
            join("server", "repo:acme/game:ref:main", "minekube")
        ),
        joining(&dir, "stranger", &registry, &relay, &[], &[], join("stranger", "repo:evil/game", "minekube")),
        joining(
            &dir,
            "elsewhere",
            &registry,
            &relay,
            &[],
            &[],
            join("elsewhere", "repo:acme/game", "another-service")
        ),
        joining(&dir, "forged", &registry, &relay, &[], &[], {
            let forger = Issuer::new("https://ci.example");
            let token = dir.join("forged.token");
            std::fs::write(&token, forger.token("repo:acme/game", "minekube")).unwrap();
            Some(JoinConfig {
                network: network.clone(),
                token,
            })
        }),
    );
    // The covered server is in the network without a claim; the others wait to be claimed.
    eventually("joining with the token", async || {
        (server.network().as_deref() == Some(network.as_str())).then_some(())
    })
    .await;
    for refused in [&stranger, &elsewhere, &forged] {
        eventually("a claim code", async || refused.claim_code()).await;
        assert_eq!(refused.network(), None);
    }

    // A join must be signed by the key it puts in, and the reason for a refusal comes back.
    let body = serde_json::json!({ "network": network, "token": issuer.token("repo:acme/game", "minekube") });
    let joins_url = format!("{}/v1/joins", registry.url);
    assert_eq!(registry.status(registry.http.post(&joins_url).json(&body)).await, 401);
    let stranger_key = key::load_or_create(&dir.join("stranger.key")).unwrap();
    let mut refused = registry
        .http
        .post(&joins_url)
        .json(&serde_json::json!({ "network": network, "token": issuer.token("repo:evil/x", "minekube") }));
    for (name, value) in registry::proof(&stranger_key) {
        refused = refused.header(name, value);
    }
    let refused = refused.send().await.unwrap();
    assert_eq!(refused.status(), 403);
    assert!(refused.text().await.unwrap().contains("subject"));

    // The network is an OpenID issuer: its key set lists the member's key, which signs its own tokens.
    let discovery: serde_json::Value = registry
        .http
        .get(format!("{}/n/{network}/.well-known/openid-configuration", registry.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(discovery["issuer"], format!("{}/n/{network}", registry.url.trim_end_matches('/')));
    let jwks: serde_json::Value = registry
        .http
        .get(discovery["jwks_uri"].as_str().unwrap())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let kids: Vec<&str> = jwks["keys"].as_array().unwrap().iter().map(|key| key["kid"].as_str().unwrap()).collect();
    assert_eq!(kids, vec![server.id().to_string().as_str()]);
    assert_eq!(jwks["keys"][0]["x"], data_encoding::BASE64URL_NOPAD.encode(server.id().as_bytes()));

    // Without the rule, the same token lets no one in any more.
    let removed = registry
        .http
        .delete(format!("{trust_url}?network={network}&issuer={}&subject=repo:acme/", issuer.url))
        .bearer_auth(registry.admin());
    assert_eq!(registry.status(removed).await, 204);
    let (late, _) = joining(&dir, "late", &registry, &relay, &[], &[], join("late", "repo:acme/game", "minekube")).await;
    eventually("a claim code", async || late.claim_code()).await;
    assert_eq!(late.network(), None);
}

/// A relay that only announces itself, for tests that need no players.
async fn quiet_relay(dir: &std::path::Path, registry: &Registry) -> Relay {
    let client = Arc::new(registry::RelayClient::new(registry.url.parse().unwrap(), registry.relay_token.clone(), None));
    let relay_listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    Relay::start(relay::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_listen,
        relay_url: None,
        key: dir.join("relay.key"),
        directory: client,
        domain: "localhost".into(),
        default_network: None,
        tls: None,
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn instances_run_the_bundles_their_network_publishes() {
    let Some(registry) = Registry::from_env() else {
        eprintln!("skipped: no MINEKUBE_REGISTRY");
        return;
    };
    let dir = scratch("registry-publish");
    let network = format!("publish-{}", std::process::id());
    let relay = quiet_relay(&dir, &registry).await;
    let ((stable, _), (canary, _)) = tokio::join!(
        instance(&dir, "stable", &registry, &relay, &[], &[]),
        instance(&dir, "canary", &registry, &relay, &[("channel", "canary")], &[]),
    );
    claim(&registry, &stable, &network).await;
    claim(&registry, &canary, &network).await;

    let publish = async |selector: &str, body: serde_json::Value| -> serde_json::Value {
        let mut request = serde_json::json!({ "network": network, "selector": selector });
        request.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
        let response = registry
            .http
            .post(format!("{}/v1/revisions", registry.url))
            .bearer_auth(registry.admin())
            .json(&request)
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success(), "{}", response.text().await.unwrap());
        response.json().await.unwrap()
    };
    let bundle = |source: &str| {
        serde_json::json!({ "bundles": [
        { "name": "game", "platform": "paper", "source": source },
        { "name": "lobby", "platform": "velocity", "source": "proxy only" },
    ] })
    };
    let installed = |instance: &str| std::fs::read_to_string(dir.join(format!("{instance}-bundles/game.js"))).ok();
    let waits_for = async |instance: &str, source: &str| {
        eventually(&format!("{instance} running {source}"), async || {
            (installed(instance).as_deref() == Some(source)).then_some(())
        })
        .await;
    };

    // Everyone, then a newer one for the canary only; a Paper server takes no Velocity bundle.
    let first = publish("", bundle("export default 1")).await;
    waits_for("stable", "export default 1").await;
    waits_for("canary", "export default 1").await;
    assert!(!dir.join("stable-bundles/lobby.js").exists());
    publish("channel=canary", bundle("export default 2")).await;
    waits_for("canary", "export default 2").await;
    assert_eq!(installed("stable").as_deref(), Some("export default 1"));

    // Rolling back: the canary runs the first revision again.
    publish("channel=canary", serde_json::json!({ "revision": first["id"] })).await;
    waits_for("canary", "export default 1").await;

    // Unpublishing everyone's: the stable instance runs nothing, the canary keeps its own; then that one goes too.
    let unpublish = async |selector: &str| {
        registry
            .http
            .delete(
                reqwest::Url::parse_with_params(
                    &format!("{}/v1/revisions", registry.url),
                    [("network", network.as_str()), ("selector", selector)],
                )
                .unwrap(),
            )
            .bearer_auth(registry.admin())
            .send()
            .await
            .unwrap()
            .status()
    };
    assert!(unpublish("").await.is_success());
    eventually("stable running nothing", async || installed("stable").is_none().then_some(())).await;
    assert_eq!(installed("canary").as_deref(), Some("export default 1"));
    assert!(unpublish("channel=canary").await.is_success());
    eventually("canary running nothing", async || installed("canary").is_none().then_some(())).await;
    assert_eq!(unpublish("channel=canary").await, reqwest::StatusCode::NOT_FOUND);

    // A member reads only its own network's bundles.
    let digest = first["bundles"][0]["digest"].as_str().unwrap().to_owned();
    let outsider = key::load_or_create(&dir.join("outsider.key")).unwrap();
    let mut request = registry.http.get(format!("{}/v1/bundles/{digest}", registry.url));
    for (name, value) in registry::proof(&outsider) {
        request = request.header(name, value);
    }
    assert_eq!(registry.status(request).await, 403);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn joins_with_an_invite_once() {
    let Some(registry) = Registry::from_env() else {
        eprintln!("skipped: no MINEKUBE_REGISTRY");
        return;
    };
    let dir = scratch("registry-invite");
    let network = format!("invite-{}", std::process::id());
    let relay = quiet_relay(&dir, &registry).await;
    let invite = async |network: &str| -> String {
        let response = registry
            .http
            .post(format!("{}/v1/invites", registry.url))
            .bearer_auth(registry.admin())
            .json(&serde_json::json!({ "network": network, "labels": { "game": "parkour" } }))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());
        let invite: serde_json::Value = response.json().await.unwrap();
        invite["token"].as_str().unwrap().to_owned()
    };
    let join = |name: &str, token: &str| {
        let file = dir.join(format!("{name}.invite"));
        std::fs::write(&file, token).unwrap();
        Some(JoinConfig {
            network: network.clone(),
            token: file,
        })
    };

    let token = invite(&network).await;
    assert!(token.starts_with("mki_"));
    let (server, _) = joining(&dir, "server", &registry, &relay, &[], &[], join("server", &token)).await;
    eventually("joining with the invite", async || {
        (server.network().as_deref() == Some(network.as_str())).then_some(())
    })
    .await;

    // It has the invite's label, which a revision's selector picks.
    let labeled = async || -> bool {
        let instances: Vec<Instance> = registry
            .http
            .get(format!("{}/v1/instances?network={network}&selector=game%3Dparkour", registry.url))
            .bearer_auth(registry.admin())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        instances.len() == 1
    };
    eventually("the invite's label", async || labeled().await.then_some(())).await;
    let published = registry
        .http
        .post(format!("{}/v1/revisions", registry.url))
        .bearer_auth(registry.admin())
        .json(&serde_json::json!({ "network": network, "selector": "game=parkour", "bundles": [{ "name": "parkour", "platform": "paper", "source": "export default 3" }] }))
        .send()
        .await
        .unwrap();
    assert!(published.status().is_success());
    eventually("the parkour bundle", async || {
        std::fs::read_to_string(dir.join("server-bundles/parkour.js"))
            .ok()
            .filter(|source| source == "export default 3")
    })
    .await;

    // Used once: another server with the same invite waits to be claimed.
    let (copy, _) = joining(&dir, "copy", &registry, &relay, &[], &[], join("copy", &token)).await;
    eventually("a claim code for the copy", async || copy.claim_code()).await;
    assert_eq!(copy.network(), None);

    // An invite to another network lets no one into this one.
    let elsewhere = invite(&format!("{network}-other")).await;
    let (stray, _) = joining(&dir, "stray", &registry, &relay, &[], &[], join("stray", &elsewhere)).await;
    eventually("a claim code for the stray", async || stray.claim_code()).await;
    assert_eq!(stray.network(), None);

    // The server restarts and shows the used invite again: its key is in the network, so it stays.
    drop(server);
    let (again, _) = joining(&dir, "server", &registry, &relay, &[], &[], join("server", &token)).await;
    eventually("the server back in its network", async || {
        (again.network().as_deref() == Some(network.as_str())).then_some(())
    })
    .await;
    // With the invite's label, which the registry keeps with its key.
    eventually("the invite's label after the restart", async || labeled().await.then_some(())).await;

    // A network has a bounded number of unused invites.
    let crowded = format!("{network}-crowded");
    let status = async || {
        registry
            .http
            .post(format!("{}/v1/invites", registry.url))
            .bearer_auth(registry.admin())
            .json(&serde_json::json!({ "network": crowded }))
            .send()
            .await
            .unwrap()
            .status()
    };
    for _ in 0..100 {
        assert!(status().await.is_success());
    }
    assert_eq!(status().await, reqwest::StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn owners_add_servers_only_with_their_consent() {
    let Some(registry) = Registry::from_env() else {
        eprintln!("skipped: no MINEKUBE_REGISTRY");
        return;
    };
    let pid = std::process::id();
    let post = async |path: &str, token: &str, body: serde_json::Value| {
        registry
            .http
            .post(format!("{}{path}", registry.url))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap()
    };
    // A player who logged in, as `mk login` does with the code the hub gives.
    let login = registry.operator.token("login", &registry.url);
    let player = serde_json::json!({ "id": format!("00000000-0000-4000-8000-{pid:012}"), "name": "Owner" });
    let code: serde_json::Value = post("/v1/logins", &login, player).await.json().await.unwrap();
    let session: serde_json::Value = post("/v1/sessions", "", serde_json::json!({ "code": code["code"], "device": "test" }))
        .await
        .json()
        .await
        .unwrap();
    let owner = session["access"].as_str().unwrap().to_owned();

    let network = format!("owned-{pid}");
    assert!(
        post("/v1/networks", &owner, serde_json::json!({ "network": network }))
            .await
            .status()
            .is_success()
    );
    // A key alone is public: the owner cannot put a server into its network by it.
    let key = iroh::SecretKey::from_bytes(&[pid as u8; 32]).public().to_string();
    let admitted = post("/v1/admissions", &owner, serde_json::json!({ "id": key, "network": network })).await;
    assert_eq!(admitted.status(), reqwest::StatusCode::FORBIDDEN);
    // An invite, which the server's operator puts there, works.
    assert!(
        post("/v1/invites", &owner, serde_json::json!({ "network": network }))
            .await
            .status()
            .is_success()
    );

    // A network an admin lets servers into is no account's to take, before they connect too.
    let managed = format!("managed-{pid}");
    let admin = registry.admin();
    assert!(
        post("/v1/admissions", &admin, serde_json::json!({ "id": key, "network": managed }))
            .await
            .status()
            .is_success()
    );
    let taken = post("/v1/networks", &owner, serde_json::json!({ "network": managed })).await;
    assert_eq!(taken.status(), reqwest::StatusCode::FORBIDDEN);
}
