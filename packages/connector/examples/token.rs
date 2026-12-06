//! A connector without a platform that prints an instance token once its instance is in a network, for testing
//! tokens against a registry: `cargo run -p connector --example token -- <connector.json> <audience>`. Prints
//! `instance <id>` at start, `token <jwt>` once it has one, and stops.

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use connect_wire::preamble::Preamble;
use minekube_connector::{Config, Connector, Events};

struct NoPlatform;

impl Events for NoPlatform {
    fn session(&self, _: u64, _: &Preamble) {}
    fn data(&self, _: u64, _: &[u8]) {}
    fn writable(&self, _: u64) {}
    fn closed(&self, _: u64, _: &str) {}
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter("info,iroh=warn,noq=warn,noq_proto=warn")
        .init();
    let mut args = std::env::args().skip(1);
    let usage = "usage: token <connector.json> <audience>";
    let file = PathBuf::from(args.next().context(usage)?);
    let audience = args.next().context(usage)?;
    let mut config: Config = serde_json::from_str(&std::fs::read_to_string(&file)?)?;
    config = config.within(file.parent().context("config folder")?);
    config.platform = "paper".into();
    config.version = "test".into();
    let connector = Connector::start(config, Arc::new(NoPlatform)).await?;
    println!("instance {}", connector.id());
    let token = loop {
        if let Some(token) = connector.token(&audience)? {
            break token;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    println!("token {token}");
    connector.stop().await;
    Ok(())
}
