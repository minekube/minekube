//! Where relays and connectors look up instances: which ones serve a host, which match a selector,
//! and who may open streams to this instance. The registry on Cloudflare answers in production; a file
//! answers in tests and offline development.

use std::{collections::BTreeMap, future::Future, path::PathBuf, pin::Pin, str::FromStr, sync::Arc};

use anyhow::{Context, Result};
use iroh::{EndpointAddr, EndpointId, RelayUrl};
use serde::{Deserialize, Serialize};

/// What an instance reports about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    /// Its control channel is connected (set by the registry).
    pub online: bool,
    /// The platform has started and takes players.
    pub ready: bool,
    pub players: u32,
    /// The most players it takes; `0` for no limit.
    pub max_players: u32,
}

/// A running endpoint, identified by its connector's key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    /// The connector's public key (its iroh endpoint id).
    pub id: String,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    #[serde(default)]
    pub status: Status,
    /// The home relay the connector is reachable through.
    #[serde(default)]
    pub relay: Option<String>,
    /// Direct addresses the connector reported.
    #[serde(default)]
    pub addrs: Vec<String>,
}

impl Instance {
    /// Whether a new player can go here.
    pub fn takes_players(&self) -> bool {
        self.status.online && self.status.ready && (self.status.max_players == 0 || self.status.players < self.status.max_players)
    }

    /// Free slots, with no limit counting as the most.
    pub fn free(&self) -> u32 {
        if self.status.max_players == 0 {
            u32::MAX
        } else {
            self.status.max_players.saturating_sub(self.status.players)
        }
    }

    pub fn endpoint_addr(&self) -> Result<EndpointAddr> {
        let id = EndpointId::from_str(&self.id).with_context(|| format!("instance id {}", self.id))?;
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

/// Picks the instance a new player goes to: one that takes players, the one with the most free slots.
pub fn pick(instances: &[Instance]) -> Option<&Instance> {
    instances
        .iter()
        .filter(|instance| instance.takes_players())
        .max_by_key(|instance| instance.free())
}

/// The answer for a host: its network and the instances that serve it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub network: String,
    pub instances: Vec<Instance>,
}

/// Who may open player streams to an instance. Only relays vouch for the client address in a preamble.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Peers {
    /// Minekube relays.
    pub relays: Vec<String>,
    /// Instances of the same network.
    pub instances: Vec<String>,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The lookups relays and connectors make.
pub trait Directory: Send + Sync + 'static {
    /// The network and instances behind a host a player typed; `None` for an unknown host.
    fn route<'a>(&'a self, host: &'a str) -> BoxFuture<'a, Result<Option<Route>>>;
    /// Instances of the own network matching a label selector in text form.
    fn select<'a>(&'a self, selector: &'a str) -> BoxFuture<'a, Result<Vec<Instance>>>;
    /// Who may open player streams to this instance: Minekube relays and the network's own instances.
    fn peers(&self) -> BoxFuture<'_, Result<Peers>>;
}

/// A directory read from a JSON file on every lookup, for tests and offline development.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Recorded {
    /// Host to route; `*` answers every host not listed.
    pub routes: BTreeMap<String, Route>,
    /// Selector text to instances, as the registry would answer.
    pub selections: BTreeMap<String, Vec<Instance>>,
    pub peers: Peers,
}

impl Recorded {
    fn route(&self, host: &str) -> Option<Route> {
        self.routes.get(host).or_else(|| self.routes.get("*")).cloned()
    }
}

/// A [`Recorded`] directory kept in memory, for tests.
impl Directory for std::sync::RwLock<Recorded> {
    fn route<'a>(&'a self, host: &'a str) -> BoxFuture<'a, Result<Option<Route>>> {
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
    fn route<'a>(&'a self, host: &'a str) -> BoxFuture<'a, Result<Option<Route>>> {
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

    fn instance(id: &str, ready: bool, players: u32, max_players: u32) -> Instance {
        Instance {
            id: id.into(),
            labels: BTreeMap::new(),
            status: Status {
                online: true,
                ready,
                players,
                max_players,
            },
            relay: None,
            addrs: vec![],
        }
    }

    #[test]
    fn picks_the_one_with_most_room() {
        let instances = [
            instance("a", true, 9, 10),
            instance("b", false, 0, 10),
            instance("c", true, 2, 10),
            instance("d", true, 10, 10),
        ];
        assert_eq!(pick(&instances).map(|i| i.id.as_str()), Some("c"));
        assert_eq!(pick(&instances[..2]).map(|i| i.id.as_str()), Some("a"));
        assert_eq!(pick(&instances[1..2]), None);
        assert_eq!(
            pick(&[instance("x", true, 50, 0), instance("y", true, 0, 100)]).map(|i| i.id.as_str()),
            Some("x")
        );
    }
}
