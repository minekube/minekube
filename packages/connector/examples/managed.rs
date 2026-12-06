//! A connector without a platform, for testing managed instances against an API: `cargo run -p connector --example
//! managed -- <connector.json> <load file>`. Its `join` names the file a host wrote the instance's enrollment token
//! into. Prints `instance <id>` at start, then `managed <json>` (`Connector::instance`) each time what the API said of
//! the instance changes. It reports the load the load file says, `<ready> <players>` (such as `true 1`), as the
//! platform would, read again every 200 ms; ready with no players without one. Runs until it is stopped.

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use connect_wire::preamble::Preamble;
use minekube_connector::{Config, Connector, Events, Load};

struct NoPlatform;

impl Events for NoPlatform {
    fn session(&self, _: u64, _: &Preamble) {}
    fn data(&self, _: u64, _: &[u8]) {}
    fn writable(&self, _: u64) {}
    fn closed(&self, _: u64, _: &str) {}
}

/// The load the file says, if it says one.
fn load(file: &std::path::Path) -> Option<Load> {
    let text = std::fs::read_to_string(file).ok()?;
    let mut words = text.split_whitespace();
    let ready = words.next()?.parse().ok()?;
    let players = words.next()?.parse().ok()?;
    Some(Load {
        ready,
        players,
        max_players: 20,
    })
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter("info,iroh=warn,noq=warn,noq_proto=warn")
        .init();
    let mut args = std::env::args().skip(1);
    let usage = "usage: managed <connector.json> <load file>";
    let file = PathBuf::from(args.next().context(usage)?);
    let load_file = PathBuf::from(args.next().context(usage)?);
    let mut config: Config = serde_json::from_str(&std::fs::read_to_string(&file)?)?;
    config = config.within(file.parent().context("config folder")?);
    config.platform = "paper".into();
    config.version = "test".into();
    let connector = Connector::start(config, Arc::new(NoPlatform)).await?;
    println!("instance {}", connector.id());
    let mut said = String::new();
    loop {
        connector.report(load(&load_file).unwrap_or(Load {
            ready: true,
            players: 0,
            max_players: 20,
        }));
        let managed = connector.instance();
        if managed != said {
            println!("managed {managed}");
            said = managed;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}
