//! `minekube-relay`: the relay as a program. See the library for what it does.

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use clap::Parser;
use minekube_connector::{connect_wire::registry::RelayInfo, directory, registry::RelayClient};
use relay::{Config, Relay, Tls};
use tracing_subscriber::EnvFilter;

/// Takes Java connections and passes them to Minekube connectors over iroh. Every option can also come from
/// its environment variable.
#[derive(Parser)]
#[command(name = "minekube-relay", version)]
#[command(group = clap::ArgGroup::new("directory").required(true).args(["registry", "directory_file"]))]
struct Args {
    /// Java players connect here.
    #[arg(long, env = "MINEKUBE_RELAY_LISTEN", default_value = "0.0.0.0:25565")]
    listen: std::net::SocketAddr,
    /// The iroh relay server over plain HTTP; with --tls-domain only iroh's captive portal check.
    #[arg(long, env = "MINEKUBE_RELAY_HTTP_LISTEN", default_value = "127.0.0.1:3340")]
    relay_listen: std::net::SocketAddr,
    /// The URL connectors use for the iroh relay [default: https://<tls-domain>, else http://<relay-listen>].
    #[arg(long, env = "MINEKUBE_RELAY_URL")]
    relay_url: Option<String>,
    /// The relay's key, made on first start. Its public key is how connectors recognize the relay.
    #[arg(long, env = "MINEKUBE_RELAY_KEY", default_value = "relay.key")]
    key: PathBuf,
    /// The registry to look up routes in and announce the relay to.
    #[arg(long, env = "MINEKUBE_REGISTRY", requires = "registry_token_file")]
    registry: Option<String>,
    /// A file with a short-lived token of an issuer the registry trusts for relays, read before each request,
    /// as its issuer renews it there: a Kubernetes projected service account token, or `mk`'s locally.
    #[arg(long, env = "MINEKUBE_REGISTRY_TOKEN_FILE")]
    registry_token_file: Option<PathBuf>,
    /// Answer lookups from a JSON file instead of the registry.
    #[arg(long, env = "MINEKUBE_RELAY_DIRECTORY_FILE")]
    directory_file: Option<PathBuf>,
    /// Where this relay runs, a label on the instances homed here.
    #[arg(long, env = "MINEKUBE_RELAY_REGION", default_value = "local")]
    region: String,
    /// Networks are reached at <network>.<domain>; other hosts are refused.
    #[arg(long, env = "MINEKUBE_NETWORK_DOMAIN", default_value = "localhost")]
    domain: String,
    /// Development: hosts outside the domain (localhost, IPs) go to this network's entry.
    #[arg(long, env = "MINEKUBE_DEFAULT_NETWORK")]
    default_network: Option<String>,
    /// Serve the iroh relay over HTTPS for this name, with a certificate the relay gets from Let's Encrypt and
    /// renews itself. Needs port 443 reachable from the internet.
    #[arg(long, env = "MINEKUBE_RELAY_TLS_DOMAIN")]
    tls_domain: Option<String>,
    /// The iroh relay over HTTPS.
    #[arg(long, env = "MINEKUBE_RELAY_HTTPS_LISTEN", default_value = "0.0.0.0:443", requires = "tls_domain")]
    https_listen: std::net::SocketAddr,
    /// Where the certificate and the ACME account are kept across restarts.
    #[arg(long, env = "MINEKUBE_RELAY_TLS_CACHE", default_value = "acme", requires = "tls_domain")]
    tls_cache: PathBuf,
    /// An address Let's Encrypt writes to about the certificate.
    #[arg(long, env = "MINEKUBE_RELAY_TLS_CONTACT", requires = "tls_domain")]
    tls_contact: Option<String>,
    /// Let's Encrypt's staging directory, for trying it out; nothing trusts its certificates.
    #[arg(long, env = "MINEKUBE_RELAY_TLS_STAGING", requires = "tls_domain")]
    tls_staging: bool,
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        // Colors only for a terminal, not in a log file.
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout()))
        .with_env_filter(
            EnvFilter::try_from_env("MINEKUBE_RELAY_LOG").unwrap_or_else(|_| EnvFilter::new("info,iroh=warn,iroh_relay=warn,noq=warn,noq_proto=warn")),
        )
        .init();
    let args = Args::parse();
    let client = match (args.registry, args.registry_token_file) {
        (Some(url), Some(token)) => Some(Arc::new(RelayClient::new(
            url.parse().context("--registry")?,
            token,
            args.default_network.clone(),
        ))),
        _ => None,
    };
    let directory: directory::Shared = match (&client, args.directory_file) {
        (Some(client), _) => client.clone(),
        (None, Some(file)) => Arc::new(directory::File(file)),
        (None, None) => unreachable!("clap requires --registry or --directory-file"),
    };
    let region = args.region;
    let config = Config {
        listen: args.listen,
        relay_listen: args.relay_listen,
        relay_url: args.relay_url,
        key: args.key,
        directory,
        domain: args.domain,
        default_network: args.default_network,
        tls: args.tls_domain.map(|domain| Tls {
            https_listen: args.https_listen,
            domain,
            cache: args.tls_cache,
            contact: args.tls_contact.map(|email| format!("mailto:{email}")),
            production: !args.tls_staging,
        }),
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
        // Ctrl-C in a terminal, SIGTERM from Kubernetes or systemd.
        #[cfg(unix)]
        {
            let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
            tokio::select! {
                result = tokio::signal::ctrl_c() => result?,
                _ = terminate.recv() => {}
            }
        }
        #[cfg(not(unix))]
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
