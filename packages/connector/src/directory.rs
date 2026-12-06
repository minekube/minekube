//! Where relays and connectors look up instances: which ones serve a host, which match a selector,
//! and who may open streams to this instance. The API on Cloudflare answers in production; a file
//! answers in tests and offline development.

use std::{collections::BTreeMap, future::Future, path::PathBuf, pin::Pin, str::FromStr, sync::Arc};

use anyhow::{Context, Result};
use iroh::{EndpointAddr, EndpointId, RelayUrl};
use serde::{Deserialize, Serialize};

pub use connect_wire::registry::{Instance, Load, Peers, Route};

/// What the API's answers mean for picking and dialing an instance.
pub trait InstanceExt {
    /// Whether a new player can go here: online, ready, and not full.
    fn takes_players(&self) -> bool;
    /// Free slots, with no limit counting as the most.
    fn free(&self) -> i64;
    /// How to reach it: its key, home relay and direct addresses.
    fn endpoint_addr(&self) -> Result<EndpointAddr>;
}

impl InstanceExt for Instance {
    fn takes_players(&self) -> bool {
        self.online && self.load.ready && (self.load.max_players == 0 || self.load.players < self.load.max_players)
    }

    fn free(&self) -> i64 {
        if self.load.max_players == 0 {
            i64::MAX
        } else {
            (self.load.max_players - self.load.players).max(0)
        }
    }

    fn endpoint_addr(&self) -> Result<EndpointAddr> {
        let id = EndpointId::from_str(&self.id).with_context(|| format!("instance id {}", *self.id))?;
        let mut addr = EndpointAddr::new(id);
        if let Some(relay) = &self.relay {
            addr = addr.with_relay_url(RelayUrl::from_str(relay).with_context(|| format!("relay {relay}"))?);
        }
        for ip in &self.addrs {
            if let Ok(ip) = ip.parse() {
                addr = addr.with_ip_addr(ip);
            }
        }
        Ok(addr)
    }
}

/// The instances a new player may go to, in the order they are tried: those that take players, the one with the
/// most free slots first.
pub fn candidates(instances: &[Instance]) -> Vec<&Instance> {
    let mut candidates: Vec<_> = instances.iter().filter(|instance| instance.takes_players()).collect();
    candidates.sort_by_key(|instance| std::cmp::Reverse(instance.free()));
    candidates
}

fn no_peers() -> Peers {
    Peers {
        relays: Vec::new(),
        instances: Vec::new(),
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The lookups relays and connectors make.
pub trait Directory: Send + Sync + 'static {
    /// The network and instances behind a host a player typed; `None` for an unknown host. Without `wake`, the route
    /// says `sleeping` when a stopped instance would wake for a login; with it, for such a login, that instance
    /// starts, and the route says `starting`.
    fn route<'a>(&'a self, host: &'a str, wake: bool) -> BoxFuture<'a, Result<Option<Route>>>;
    /// Instances of the own network matching a label selector in text form.
    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>>;
    /// Who may open player streams to this instance: Minekube relays and the network's own instances.
    fn peers(&self) -> BoxFuture<'_, Result<Peers>>;
}

/// A directory read from a JSON file on every lookup, for tests and offline development.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Recorded {
    /// Host to route; `*` answers every host not listed.
    #[serde(default)]
    pub routes: BTreeMap<String, Route>,
    /// Selector text to instances, as the API would answer.
    #[serde(default)]
    pub selections: BTreeMap<String, Vec<Instance>>,
    #[serde(default = "no_peers")]
    pub peers: Peers,
}

impl Default for Recorded {
    fn default() -> Self {
        Self {
            routes: BTreeMap::new(),
            selections: BTreeMap::new(),
            peers: no_peers(),
        }
    }
}

impl Recorded {
    fn route(&self, host: &str) -> Option<Route> {
        self.routes.get(host).or_else(|| self.routes.get("*")).cloned()
    }
}

/// A [`Recorded`] directory kept in memory, for tests.
impl Directory for std::sync::RwLock<Recorded> {
    fn route<'a>(&'a self, host: &'a str, _wake: bool) -> BoxFuture<'a, Result<Option<Route>>> {
        let route = self.read().expect("directory lock").route(host);
        Box::pin(async move { Ok(route) })
    }

    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>> {
        let instances = self.read().expect("directory lock").selections.get(selector).cloned().unwrap_or_default();
        Box::pin(async move { Ok(instances) })
    }

    fn peers(&self) -> BoxFuture<'_, Result<Peers>> {
        let peers = self.read().expect("directory lock").peers.clone();
        Box::pin(async move { Ok(peers) })
    }
}

/// A [`Recorded`] directory in a file, read again on every lookup.
#[derive(Debug, Clone)]
pub struct File(pub PathBuf);

impl File {
    async fn load(&self) -> Result<Recorded> {
        let text = tokio::fs::read_to_string(&self.0)
            .await
            .with_context(|| format!("reading {}", self.0.display()))?;
        serde_json::from_str(&text).with_context(|| format!("parsing {}", self.0.display()))
    }
}

impl Directory for File {
    fn route<'a>(&'a self, host: &'a str, _wake: bool) -> BoxFuture<'a, Result<Option<Route>>> {
        Box::pin(async move { Ok(self.load().await?.route(host)) })
    }

    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>> {
        Box::pin(async move { Ok(self.load().await?.selections.get(selector).cloned().unwrap_or_default()) })
    }

    fn peers(&self) -> BoxFuture<'_, Result<Peers>> {
        Box::pin(async move { Ok(self.load().await?.peers) })
    }
}

pub type Shared = Arc<dyn Directory>;

#[cfg(test)]
mod tests {
    use super::*;

    fn instance(id: &str, ready: bool, players: i64, max_players: i64) -> Instance {
        Instance {
            id: id.repeat(64).parse().unwrap(),
            labels: std::collections::HashMap::new().into(),
            online: true,
            load: Load { ready, players, max_players },
            relay: None,
            addrs: vec![],
        }
    }

    #[test]
    fn tries_the_one_with_most_room_first() {
        let first = |instances: &[Instance]| candidates(instances).iter().map(|i| i.id[..1].to_string()).collect::<Vec<_>>();
        let instances = [
            instance("a", true, 9, 10),
            instance("b", false, 0, 10),
            instance("c", true, 2, 10),
            instance("d", true, 10, 10),
        ];
        assert_eq!(first(&instances), ["c", "a"]);
        assert_eq!(first(&instances[..2]), ["a"]);
        assert!(first(&instances[1..2]).is_empty());
        assert_eq!(first(&[instance("e", true, 50, 0), instance("f", true, 0, 100)]), ["e", "f"]);
    }
}
