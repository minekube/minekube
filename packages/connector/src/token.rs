//! Instance tokens: short-lived JWTs the instance signs with its own key, so a service it calls (a Worker, any
//! backend) knows which server of which network calls, without a secret in the bundle. The network is the
//! issuer: the registry lists the keys of its members at `<issuer>/jwks` (the `kid` is the instance id), so
//! any JWT library verifies a token against that key set and the issuer. The key never leaves the connector.

use std::{
    collections::BTreeMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Result, bail};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use iroh::SecretKey;
use reqwest::Url;
use serde::Serialize;

/// How long a token is good for. A caller asks for a new one for each connection it opens.
pub const LIFETIME: Duration = Duration::from_secs(5 * 60);

/// The prefix of the labels the registry sets; an instance's own labels under it are not its to say,
/// but for `minekube.com/entry` (as `own` in `apps/registry/src/Instances.ts`).
const SYSTEM_PREFIX: &str = "minekube.com/";
const ENTRY_LABEL: &str = "minekube.com/entry";

/// The issuer of a network's tokens: the network under the origin the instance reaches the registry at, as the
/// registry's own discovery document says it (`issuerOf` in `apps/registry/src/Identity.ts`).
pub fn issuer(registry: &Url, network: &str) -> String {
    format!("{}/n/{network}", registry.origin().ascii_serialization())
}

/// Whether `audience` is the registry the instance belongs to, or one of its networks: a token for it would let the
/// bundle, not the connector, show the registry what the instance is. Joining and every other call of the
/// connector's own are signed by the connector itself, never with these tokens. `minekube` is the audience trust
/// rules take unless told otherwise. Hosts compare without case and a final dot, and on this machine `localhost` and
/// the loopback addresses are one host.
pub fn names_registry(registry: &Url, audience: &str) -> bool {
    let audience = audience.trim();
    if audience.eq_ignore_ascii_case("minekube") {
        return true;
    }
    audience.parse::<Url>().is_ok_and(|url| same_origin(registry, &url))
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.port_or_known_default() == b.port_or_known_default() && host_of(a).is_some_and(|host| Some(host) == host_of(b))
}

/// A URL's host as one registry is known by: lower case, without a final dot, and loopback as one.
fn host_of(url: &Url) -> Option<String> {
    let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    Some(if matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]") {
        "loopback".to_string()
    } else {
        host
    })
}

/// The labels a token carries, as the registry shows the instance (`view` in `apps/registry/src/Instances.ts`) but
/// for its region: its own (from its config, as it says them in `Hello`), over them those the registry `granted` it
/// when it joined (a trust rule's, an invite's), and the platform and version it runs.
pub fn labels(own: &BTreeMap<String, String>, granted: &BTreeMap<String, String>, platform: &str, version: &str) -> BTreeMap<String, String> {
    let mut labels: BTreeMap<String, String> = own
        .iter()
        .chain(granted)
        .filter(|(key, _)| key.as_str() == ENTRY_LABEL || !key.starts_with(SYSTEM_PREFIX))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    for (name, value) in [("platform", platform), ("version", version)] {
        if !value.is_empty() {
            labels.insert(format!("{SYSTEM_PREFIX}{name}"), value.to_string());
        }
    }
    labels
}

#[derive(Serialize)]
struct Header<'a> {
    alg: &'a str,
    typ: &'a str,
    kid: &'a str,
}

/// The claims of an instance token.
#[derive(Debug, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct Claims {
    /// The network's issuer.
    pub iss: String,
    /// The instance id: the hex Ed25519 public key, also the `kid` in the network's key set.
    pub sub: String,
    /// Whom the token is for, as the caller names it.
    pub aud: String,
    pub iat: u64,
    pub exp: u64,
    /// The instance's labels ([`labels`]).
    pub labels: BTreeMap<String, String>,
}

/// Signs a token for `audience` with `key`, issued by `issuer`, valid from `now` for [`LIFETIME`].
pub fn sign(key: &SecretKey, issuer: &str, audience: &str, labels: BTreeMap<String, String>, now: SystemTime) -> Result<String> {
    if audience.trim().is_empty() {
        bail!("a token needs an audience: whom it is for");
    }
    let id = key.public().to_string();
    let iat = now.duration_since(UNIX_EPOCH)?.as_secs();
    let claims = Claims {
        iss: issuer.to_string(),
        sub: id.clone(),
        aud: audience.to_string(),
        iat,
        exp: iat + LIFETIME.as_secs(),
        labels,
    };
    let header = Header {
        alg: "EdDSA",
        typ: "JWT",
        kid: &id,
    };
    let signed = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header)?),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?)
    );
    let signature = key.sign(signed.as_bytes());
    Ok(format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(token: &str, index: usize) -> serde_json::Value {
        let part = token.split('.').nth(index).unwrap();
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap()
    }

    #[test]
    fn a_token_is_a_jwt_signed_by_the_instance() {
        let key = SecretKey::from_bytes(&[3; 32]);
        let id = key.public().to_string();
        let now = UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let labels = BTreeMap::from([("stage".to_string(), "lobby".to_string())]);
        let token = sign(&key, "http://127.0.0.1:4776/n/dev", "https://friends.example", labels.clone(), now).unwrap();

        assert_eq!(token.split('.').count(), 3);
        assert_eq!(part(&token, 0), serde_json::json!({ "alg": "EdDSA", "typ": "JWT", "kid": id }));
        let claims: Claims = serde_json::from_value(part(&token, 1)).unwrap();
        assert_eq!(
            claims,
            Claims {
                iss: "http://127.0.0.1:4776/n/dev".into(),
                sub: id.clone(),
                aud: "https://friends.example".into(),
                iat: 1_800_000_000,
                exp: 1_800_000_300,
                labels,
            }
        );

        // The signature covers header and claims, with the key the id names.
        let (signed, signature) = token.rsplit_once('.').unwrap();
        let signature: [u8; 64] = URL_SAFE_NO_PAD.decode(signature).unwrap().try_into().unwrap();
        let signature = iroh::Signature::from_bytes(&signature);
        key.public().verify(signed.as_bytes(), &signature).unwrap();
        assert!(key.public().verify(format!("{signed}x").as_bytes(), &signature).is_err());
        assert_eq!(id.parse::<iroh::PublicKey>().unwrap(), key.public());
    }

    #[test]
    fn a_token_needs_an_audience() {
        let key = SecretKey::from_bytes(&[3; 32]);
        assert!(sign(&key, "http://registry/n/dev", " ", BTreeMap::new(), SystemTime::now()).is_err());
    }

    #[test]
    fn the_issuer_is_the_network_under_the_registrys_origin() {
        let issuer = |url: &str| issuer(&url.parse().unwrap(), "dev");
        assert_eq!(issuer("http://127.0.0.1:4776/"), "http://127.0.0.1:4776/n/dev");
        assert_eq!(issuer("https://registry.example/"), "https://registry.example/n/dev");
        assert_eq!(issuer("https://registry.example:443/some/path"), "https://registry.example/n/dev");
    }

    #[test]
    fn a_token_is_never_for_the_registry() {
        let registry: Url = "https://registry.example/".parse().unwrap();
        assert!(names_registry(&registry, "https://registry.example"));
        assert!(names_registry(&registry, "https://registry.example/n/play"));
        assert!(!names_registry(&registry, "https://friends.example.workers.dev"));
        assert!(!names_registry(&registry, "http://registry.example"));
        // Trust rules take `minekube` as their audience unless told otherwise, and a host written with its final dot
        // or in capitals is the same host.
        assert!(names_registry(&registry, "minekube"));
        assert!(names_registry(&registry, " Minekube "));
        assert!(names_registry(&registry, "https://registry.example./n/play"));
        assert!(names_registry(&registry, "https://REGISTRY.example:443"));
        // On this machine, localhost and the loopback addresses are one registry.
        let local: Url = "http://localhost:4776/".parse().unwrap();
        assert!(names_registry(&local, "http://127.0.0.1:4776/n/dev"));
        assert!(names_registry(&local, "http://[::1]:4776"));
        assert!(!names_registry(&local, "http://127.0.0.1:8787"));
        assert!(!names_registry(&local, "http://localhost:8787"));
    }

    #[test]
    fn labels_are_the_instances_own_those_it_was_granted_and_its_platform() {
        let own = BTreeMap::from([
            ("stage".to_string(), "lobby".to_string()),
            ("game".to_string(), "mine".to_string()),
            ("minekube.com/entry".to_string(), "true".to_string()),
            ("minekube.com/region".to_string(), "made-up".to_string()),
        ]);
        let granted = BTreeMap::from([("game".to_string(), "parkour".to_string())]);
        let labels = labels(&own, &granted, "paper", "1.21.11");
        assert_eq!(
            labels,
            BTreeMap::from([
                ("stage".to_string(), "lobby".to_string()),
                ("game".to_string(), "parkour".to_string()),
                ("minekube.com/entry".to_string(), "true".to_string()),
                ("minekube.com/platform".to_string(), "paper".to_string()),
                ("minekube.com/version".to_string(), "1.21.11".to_string()),
            ])
        );
    }
}
