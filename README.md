# Minekube Edge Stack

Minekube's next Connect stack: native Cloudflare Workers for coordination, Rust for the Minecraft data plane. New stack work lives here. The existing Minekube services continue to serve production while components earn parity.

| Component | Runtime | Included today |
|---|---|---|
| [`apps/control`](apps/control) | TypeScript + Effect on Cloudflare Workers | `/healthz` and a Wrangler development setup |
| [`apps/java-edge`](apps/java-edge) | Rust + Tokio on Linux | A bounded Java server-list status and ping responder on TCP 25565. Login and tunnel forwarding are not implemented. |

## Run locally

Use Bun 1.4.4 and Rust via `rustup`. The Rust toolchain is pinned in the repository.

```sh
bun install --frozen-lockfile
bun run dev:control
```

In another terminal:

```sh
curl -fsS http://localhost:8787/healthz
cargo run --locked -p minekube-java-edge
```

Add `localhost:25565` to a Java 26.3 client's multiplayer server list to see the scaffold MOTD. `JAVA_BIND` overrides the listener address.

```sh
bun run check:control
bun run build:control
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

The [Fly template](deploy/fly/java-edge.toml) uses a 256 MB VM for the status-only baseline. The [same image](deploy/java-edge.Dockerfile) can run on Bunny Magic Containers with a TCP endpoint:

```sh
docker build -f deploy/java-edge.Dockerfile -t minekube-java-edge .
docker run --rm -p 127.0.0.1:25565:25565 minekube-java-edge
```

CI checks and builds both components. The Worker has no public route configured, and the Fly template has no app assigned.

## Architecture

- **Cloudflare:** keep registration, authentication, and routing policy on Workers. Use hibernating Durable Objects for connector watches. Keep existing Postgres authoritative through Hyperdrive; use fresh reads for credentials and permissions.
- **Game edge:** keep TCP, UDP, translation, and gameplay bytes on the Linux edge. The control plane should return a route to the exact edge instance that owns a pending join. Gameplay callbacks need to work on Fly and Bunny without relying on Fly-specific routing in the Connect wire protocol.
- **Java:** serve server-list status from cached connector snapshots. Compare a slim Gate deployment and the Rust edge under the same traffic, with real connector joins and version compatibility. Treat the 256 MB scaffold setting as a test point, not a production size.
- **Bedrock:** use [Geyserite](https://github.com/minekube/geyserite) as the reference for a Rust translation path. Prove NetherNet and legacy RakNet with real clients and compare against native [GeyserLite](https://github.com/minekube/geyserlite) before changing ingress. HTTP signaling may move to Workers if stock-client port and session routing work.

Record whole-instance memory, CPU throttling, join latency, disconnects, and metered outbound traffic when comparing providers. A topology change should reduce both the bill and the number of systems we have to operate.
