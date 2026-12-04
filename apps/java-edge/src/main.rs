mod java;

use std::{env, io, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};

const MAX_CONNECTIONS: usize = 256;
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let bind = env::var("JAVA_BIND").unwrap_or_else(|_| "127.0.0.1:25565".to_owned());
    let listener = TcpListener::bind(&bind).await?;
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    eprintln!("Java status listener ready on {}", listener.local_addr()?);

    loop {
        let (mut stream, _) = listener.accept().await?;
        if let Ok(permit) = Arc::clone(&slots).try_acquire_owned() {
            tokio::spawn(async move {
                let _permit = permit;
                let _ = timeout(STATUS_TIMEOUT, java::serve_status(&mut stream)).await;
            });
        }
    }
}
