//! A connector whose platform echoes every byte back, for measuring the connector and the relay without
//! a Minecraft server: `cargo run --release -p connector --example echo -- <connector.json>`. Its paths
//! are relative to the config's folder, as in a plugin folder. Prints its resident memory every 10 s.

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use connect_wire::preamble::Preamble;
use minekube_connector::{Config, Connector, Events};
use tokio::sync::mpsc;

struct Echo(mpsc::UnboundedSender<(u64, Vec<u8>)>);

impl Events for Echo {
    fn session(&self, _: u64, _: &Preamble) {}

    fn data(&self, id: u64, bytes: &[u8]) {
        let _ = self.0.send((id, bytes.to_vec()));
    }

    fn writable(&self, _: u64) {}

    fn closed(&self, _: u64, _: &str) {}
}

fn rss_kib() -> String {
    let pid = std::process::id().to_string();
    std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &pid])
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .unwrap_or_default()
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_env_filter("info,iroh=warn,noq=warn,noq_proto=warn").init();
    let file = PathBuf::from(std::env::args().nth(1).context("usage: echo <connector.json>")?);
    let config: Config = serde_json::from_str(&std::fs::read_to_string(&file)?)?;
    let config = config.within(file.parent().context("config folder")?);
    let (echo, mut echoed) = mpsc::unbounded_channel();
    let connector = Arc::new(Connector::start(config, Arc::new(Echo(echo))).await?);
    println!("instance {}", connector.id());
    let writer = connector.clone();
    tokio::spawn(async move {
        while let Some((id, bytes)) = echoed.recv().await {
            writer.write(id, &bytes);
        }
    });
    // Stopped as a platform stops it: the connector closes its connections, so peers know at once.
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        println!("rss {} KiB, {} sessions", rss_kib(), connector.sessions());
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(10)) => {}
            _ = terminate.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    connector.stop().await;
    Ok(())
}
