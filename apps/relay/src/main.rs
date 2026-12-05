//! `minekube-relay`: the relay as a program. See the library for what it does.

use std::{path::PathBuf, sync::Arc};

use anyhow::{Context, Result, bail};
use minekube_connector::directory;
use relay::{Config, Relay};
use tracing_subscriber::EnvFilter;

const USAGE: &str = "\
minekube-relay: takes Java connections and passes them to Minekube connectors over iroh.

Options:
  --listen <addr>            Java players connect here (default 0.0.0.0:25565)
  --relay-listen <addr>      the iroh relay server, plain HTTP (default 127.0.0.1:3340)
  --relay-url <url>          the URL connectors use for the iroh relay (default http://<relay-listen>)
  --key <file>               the relay's key, made on first start (default relay.key)
  --directory-file <file>    answer lookups from a JSON file instead of the registry
  --default-network <name>   development: unknown hosts (localhost, IPs) go to this network's entry
";

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_env("MINEKUBE_RELAY_LOG").unwrap_or_else(|_| EnvFilter::new("info,iroh=warn,iroh_relay=warn,noq=warn,noq_proto=warn")),
        )
        .init();
    let mut listen = "0.0.0.0:25565".to_string();
    let mut relay_listen = "127.0.0.1:3340".to_string();
    let mut relay_url = None;
    let mut key = PathBuf::from("relay.key");
    let mut directory_file = None;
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
            "--default-network" => default_network = Some(value()?),
            "-h" | "--help" => {
                print!("{USAGE}");
                return Ok(());
            }
            other => bail!("unknown option {other}\n\n{USAGE}"),
        }
    }
    let directory: directory::Shared = match directory_file {
        Some(file) => Arc::new(directory::File(file)),
        None => bail!("--directory-file is required until the registry client exists"),
    };
    let config = Config {
        listen: listen.parse().context("--listen")?,
        relay_listen: relay_listen.parse().context("--relay-listen")?,
        relay_url,
        key,
        directory,
        default_network,
    };
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(async {
        let relay = Relay::start(config).await?;
        tokio::signal::ctrl_c().await?;
        relay.stop().await;
        Ok(())
    })
}
