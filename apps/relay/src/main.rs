//! `minekube-relay`: the relay as a program. See the library for what it does.

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use minekube_connector::{connect_wire::registry::RelayInfo, directory, registry::RelayClient};
use relay::{Config, Relay};
use tracing_subscriber::EnvFilter;

const USAGE: &str = "\
minekube-relay: takes Java connections and passes them to Minekube connectors over iroh.

Options:
  --listen <addr>            Java players connect here (default 0.0.0.0:25565)
  --relay-listen <addr>      the iroh relay server, plain HTTP (default 127.0.0.1:3340)
  --relay-url <url>          the URL connectors use for the iroh relay (default http://<relay-listen>)
  --key <file>               the relay's key, made on first start (default relay.key)
  --registry <url>           the registry; the relay token comes from MINEKUBE_RELAY_TOKEN
  --region <name>            where this relay runs, a label on the instances homed here (default local)
  --domain <domain>          networks are reached at <network>.<domain>; other hosts are refused (default localhost)
  --directory-file <file>    answer lookups from a JSON file instead of the registry
  --default-network <name>   development: hosts outside the domain (localhost, IPs) go to this network's entry
";

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        // Colors only for a terminal, not in a log file.
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout()))
        .with_env_filter(
            EnvFilter::try_from_env("MINEKUBE_RELAY_LOG").unwrap_or_else(|_| EnvFilter::new("info,iroh=warn,iroh_relay=warn,noq=warn,noq_proto=warn")),
        )
        .init();
    let mut listen = "0.0.0.0:25565".to_string();
    let mut relay_listen = "127.0.0.1:3340".to_string();
    let mut relay_url = None;
    let mut key = PathBuf::from("relay.key");
    let mut directory_file = None;
    let mut registry = None;
    let mut region = "local".to_string();
    let mut domain = "localhost".to_string();
    let mut default_network = None;
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let mut value = || args.next().with_context(|| format!("{flag} needs a value"));
        match flag.as_str() {
            "--listen" => listen = value()?,
            "--relay-listen" => relay_listen = value()?,
            "--relay-url" => relay_url = Some(value()?),
            "--key" => key = value()?.into(),
            "--directory-file" => directory_file = Some(PathBuf::from(value()?)),
            "--registry" => registry = Some(value()?),
            "--region" => region = value()?,
            "--domain" => domain = value()?,
            "--default-network" => default_network = Some(value()?),
            "-h" | "--help" => {
                print!("{USAGE}");
                return Ok(());
            }
            other => bail!("unknown option {other}\n\n{USAGE}"),
        }
    }
    let client = match registry {
        Some(url) => {
            let token = std::env::var("MINEKUBE_RELAY_TOKEN").context("--registry needs MINEKUBE_RELAY_TOKEN")?;
            Some(Arc::new(RelayClient::new(url.parse().context("--registry")?, token, default_network.clone())))
        }
        None => None,
    };
    let directory: directory::Shared = match (&client, directory_file) {
        (Some(client), None) => client.clone(),
        (None, Some(file)) => Arc::new(directory::File(file)),
        _ => bail!("give either --registry or --directory-file\n\n{USAGE}"),
    };
    let config = Config {
        listen: listen.parse().context("--listen")?,
        relay_listen: relay_listen.parse().context("--relay-listen")?,
        relay_url,
        key,
        directory,
        domain,
        default_network,
    };
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(async {
        let relay = Relay::start(config).await?;
        if let Some(client) = client {
            let info = RelayInfo {
                id: relay.id.to_string().parse().map_err(|error| anyhow::anyhow!("relay id: {error}"))?,
                url: relay.relay_url.to_string(),
                region,
            };
            tokio::spawn(announce(client, info));
        }
        tokio::signal::ctrl_c().await?;
        relay.stop().await;
        Ok(())
    })
}

/// Tells the registry about this relay now and every minute, so instances accept its streams.
async fn announce(client: Arc<RelayClient>, relay: RelayInfo) {
    let mut announced = false;
    loop {
        match client.announce(&relay).await {
            Ok(()) if !announced => {
                tracing::info!("announced to the registry");
                announced = true;
            }
            Ok(()) => {}
            Err(error) => tracing::warn!("announcing to the registry failed: {error:#}"),
        }
        tokio::time::sleep(Duration::from_secs(if announced { 60 } else { 2 })).await;
    }
}
