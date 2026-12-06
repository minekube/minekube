//! Bundles the registry assigns this instance (`Bundles` on the control channel, from `mk deploy`): fetched from
//! the registry by digest, checked against it, and written into the folder the platform's runtime loads bundles
//! from, which swaps each one in as it does for `mk dev`. The connector removes only bundles it wrote itself.

use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use connect_wire::registry::Bundle;
use tokio::sync::watch;
use tracing::{info, warn};

use crate::registry::InstanceClient;

/// The file that lists the bundles the connector wrote, by name.
const PUBLISHED: &str = ".minekube-published.json";

/// The SHA-256 of `bytes`, hex, as the registry addresses bundles.
pub fn digest(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Keeps `directory` at the latest bundles `wanted` holds, for as long as the connector runs, on a platform at
/// `running` (its version, as the registry's `minekube.com/version` label has it). A failed attempt is tried again
/// with backoff, unless newer bundles come first.
pub async fn run(registry: InstanceClient, directory: PathBuf, running: String, mut wanted: watch::Receiver<Option<Vec<Bundle>>>) {
    while wanted.changed().await.is_ok() {
        let mut backoff = Duration::from_secs(1);
        loop {
            let Some(bundles) = wanted.borrow_and_update().clone() else { break };
            match sync(&registry, &directory, &running, &bundles).await {
                Ok(()) => break,
                Err(error) => warn!("installing the network's bundles failed, again in {}s: {error:#}", backoff.as_secs()),
            }
            tokio::select! {
                _ = tokio::time::sleep(backoff) => backoff = (backoff * 2).min(Duration::from_secs(60)),
                changed = wanted.changed() => if changed.is_err() { return },
            }
        }
    }
}

/// The platform version a bundle was built for, if it names one and the platform at `running` is another: Velocity
/// says its commit and build after a space (`3.4.0-SNAPSHOT (git-8f8b3b2e-b500)`), which a bundle never names.
pub fn other_version<'a>(bundle: &'a Bundle, running: &str) -> Option<&'a str> {
    let built: &str = bundle.version.as_deref()?;
    (running.split_whitespace().next() != Some(built)).then_some(built)
}

/// Writes each bundle that is missing or different, and removes those written before that are no longer wanted.
/// A file of that name the connector did not write (one `mk dev` installs, or the operator's) stays as it is.
/// Each bundle counts as written the moment it is, so one that fails halfway leaves nothing behind for good.
/// A bundle built for another version than the platform at `running` is installed too, with a warning: the
/// platform's API rarely breaks between versions, and `mk deploy` warned about it before.
pub async fn sync(registry: &InstanceClient, directory: &Path, running: &str, bundles: &[Bundle]) -> Result<()> {
    tokio::fs::create_dir_all(directory)
        .await
        .with_context(|| format!("creating {}", directory.display()))?;
    let published = directory.join(PUBLISHED);
    let mut written: BTreeSet<String> = match tokio::fs::read(&published).await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => BTreeSet::new(),
    };
    for bundle in bundles {
        let name: &str = &bundle.name;
        let wanted: &str = &bundle.digest;
        let file = directory.join(format!("{name}.js"));
        match tokio::fs::read(&file).await {
            Ok(bytes) if digest(&bytes) == wanted => continue,
            Ok(_) if !written.contains(name) => {
                warn!(
                    bundle = name,
                    "not installing the network's bundle: {name}.js is there and the connector did not write it"
                );
                continue;
            }
            _ => {}
        }
        let bytes = registry.bundle(wanted).await?;
        if digest(&bytes) != wanted {
            bail!("the registry sent {name} with another digest than {wanted}");
        }
        if written.insert(name.to_string()) {
            write(directory, PUBLISHED, &serde_json::to_vec(&written)?).await?;
        }
        write(directory, &format!("{name}.js"), &bytes).await?;
        info!(bundle = name, revision = &wanted[..12], "installed the network's bundle");
        if let Some(built) = other_version(bundle, running) {
            warn!(bundle = name, built, running, "installed a bundle built for another platform version");
        }
    }
    let now: BTreeSet<&str> = bundles.iter().map(|bundle| bundle.name.as_str()).collect();
    let gone: Vec<String> = written.iter().filter(|name| !now.contains(name.as_str())).cloned().collect();
    for name in gone {
        match tokio::fs::remove_file(directory.join(format!("{name}.js"))).await {
            Ok(()) => info!(bundle = %name, "removed a bundle the network no longer assigns"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).with_context(|| format!("removing {name}.js")),
        }
        written.remove(&name);
        write(directory, PUBLISHED, &serde_json::to_vec(&written)?).await?;
    }
    Ok(())
}

/// Writes next to the final name, then renames, so the runtime never reads half a file.
async fn write(directory: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let temporary = directory.join(format!(".{name}.tmp"));
    tokio::fs::write(&temporary, bytes)
        .await
        .with_context(|| format!("writing {}", temporary.display()))?;
    tokio::fs::rename(&temporary, directory.join(name))
        .await
        .with_context(|| format!("installing {name}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use iroh::SecretKey;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;

    /// A registry that answers every request with `body`, counting them.
    async fn registry(body: &'static [u8]) -> (InstanceClient, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap()).parse().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let counted = requests.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::SeqCst);
                let mut request = Vec::new();
                let mut buffer = [0; 1024];
                while !request.ends_with(b"\r\n\r\n") {
                    let read = stream.read(&mut buffer).await.unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                stream.write_all(head.as_bytes()).await.unwrap();
                stream.write_all(body).await.unwrap();
            }
        });
        (InstanceClient::new(base, SecretKey::from_bytes(&[7; 32])), requests)
    }

    /// The platform version the tests' connector runs.
    const RUNNING: &str = "26.3";

    #[test]
    fn tells_a_bundle_built_for_another_version() {
        let built = |version: Option<&str>| -> Bundle {
            let mut bundle = serde_json::json!({ "name": "arena", "platform": "paper", "digest": "0".repeat(64) });
            if let Some(version) = version {
                bundle["version"] = version.into();
            }
            serde_json::from_value(bundle).unwrap()
        };
        assert_eq!(other_version(&built(Some("1.21.8")), "26.3"), Some("1.21.8"));
        assert_eq!(other_version(&built(Some("26.3")), "26.3"), None);
        assert_eq!(
            other_version(&built(None), "26.3"),
            None,
            "a bundle uploaded without a version installs as before"
        );
        assert_eq!(
            other_version(&built(Some("3.4.0-SNAPSHOT")), "3.4.0-SNAPSHOT (git-8f8b3b2e-b500)"),
            None,
            "Velocity's commit and build are not its version"
        );
    }

    fn bundle(name: &str, digest: &str) -> Bundle {
        serde_json::from_value(serde_json::json!({ "name": name, "platform": "paper", "digest": digest })).unwrap()
    }

    fn folder(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!("minekube-bundles-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[tokio::test]
    async fn installs_once_and_removes_only_what_it_wrote() {
        const SOURCE: &[u8] = b"export default 1";
        let (registry, requests) = registry(SOURCE).await;
        let directory = folder("sync");
        std::fs::write(directory.join("own.js"), "mine").unwrap();
        let wanted = [bundle("bedwars", &digest(SOURCE))];

        sync(&registry, &directory, RUNNING, &wanted).await.unwrap();
        assert_eq!(std::fs::read(directory.join("bedwars.js")).unwrap(), SOURCE);
        sync(&registry, &directory, RUNNING, &wanted).await.unwrap();
        assert_eq!(requests.load(Ordering::SeqCst), 1, "an installed bundle is not fetched again");

        sync(&registry, &directory, RUNNING, &[]).await.unwrap();
        assert!(!directory.join("bedwars.js").exists());
        assert_eq!(std::fs::read_to_string(directory.join("own.js")).unwrap(), "mine");
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test]
    async fn leaves_a_file_of_the_same_name_it_did_not_write() {
        const SOURCE: &[u8] = b"export default 1";
        let (registry, requests) = registry(SOURCE).await;
        let directory = folder("foreign");
        std::fs::write(directory.join("bedwars.js"), "mk dev's").unwrap();
        std::fs::write(directory.join("lobby.js"), SOURCE).unwrap();

        sync(
            &registry,
            &directory,
            RUNNING,
            &[bundle("bedwars", &digest(SOURCE)), bundle("lobby", &digest(SOURCE))],
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read_to_string(directory.join("bedwars.js")).unwrap(), "mk dev's");
        assert_eq!(requests.load(Ordering::SeqCst), 0);

        sync(&registry, &directory, RUNNING, &[]).await.unwrap();
        assert!(
            directory.join("bedwars.js").exists() && directory.join("lobby.js").exists(),
            "neither was the connector's"
        );
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test]
    async fn remembers_what_it_wrote_when_a_later_bundle_fails() {
        const SOURCE: &[u8] = b"export default 1";
        let (registry, _) = registry(SOURCE).await;
        let directory = folder("partial");
        let error = sync(
            &registry,
            &directory,
            RUNNING,
            &[bundle("arena", &digest(SOURCE)), bundle("bedwars", &digest(b"other"))],
        )
        .await;
        assert!(error.is_err());
        assert!(directory.join("arena.js").exists());

        sync(&registry, &directory, RUNNING, &[]).await.unwrap();
        assert!(!directory.join("arena.js").exists(), "a bundle written before the failure is removed later");
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test]
    async fn refuses_a_bundle_that_is_not_what_was_assigned() {
        let (registry, _) = registry(b"something else").await;
        let directory = folder("refuse");
        let error = sync(&registry, &directory, RUNNING, &[bundle("bedwars", &digest(b"export default 1"))])
            .await
            .unwrap_err();
        assert!(error.to_string().contains("another digest"), "{error:#}");
        assert!(!directory.join("bedwars.js").exists());
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
