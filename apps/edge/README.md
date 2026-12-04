# Minecraft Edge

**Ownership:** The hosted Minekube edge is private. [Moxy](https://github.com/minekube/moxy) and [Gate](https://github.com/minekube/gate) are the production baseline. Gate source is pinned at [`vendor/gate`](../../vendor/gate). A general-purpose Rust Gate and reusable protocol crates would be a separate project, with their own releases and no dependency on Minekube accounts or infrastructure.

**Target:** Keep stock Java TCP and Connect gameplay tunnels on Fly initially. Compare the same implementation on Bunny using billed memory, CPU, both sides of gameplay egress, regional routing, and raw-ingress protection before choosing a provider. Preserve custom hostname routing, client IP attribution, and delivery of the connector callback to the instance that admitted the player.

## Rust design

Start with four boundaries: **wire codec**, **session state machine**, **transport**, and **application policy**. The first two own bounded framing and protocol transitions without sockets or deployment dependencies. A transport drives the state machine and handles timeouts, backpressure, and draining. A public proxy and a future custom server can reuse the codec and relevant session logic; game mechanics and Minekube-specific auth, routing, and telemetry belong in their respective applications. Keep version translation behind a separate interface and retain Gate/ViaLite where necessary until compatibility is proven.

| Reference | What to take from it |
|---|---|
| [Cloudflare FL2 and Oxy](https://blog.cloudflare.com/20-percent-internet-upgrade/) | FL2 is the edge system, Oxy its internal proxy framework. Borrow explicit inputs and outputs, ordered phases, and I/O owned by the runtime. |
| [Cloudflare Pingora](https://github.com/cloudflare/pingora) | Apache-2.0. Compare `pingora-core`'s [`ServerApp`](https://github.com/cloudflare/pingora/blob/main/pingora-core/src/apps/mod.rs) TCP hook and graceful lifecycle against plain [Tokio](https://tokio.rs/). Its HTTP proxy is not the Minecraft packet pipeline. |
| [Infrarust](https://github.com/Shadowner/Infrarust) | Useful Rust proxy comparison for hostname routing, passthrough, and login interception. AGPL-3.0; use as a reference and benchmark. Review the license before reusing code. |
| [Azalea](https://github.com/azalea-rs/azalea), [Valence](https://github.com/valence-rs/valence), [Pumpkin](https://github.com/Pumpkin-MC/Pumpkin) | Compare client codecs and fixtures, custom-server APIs, and vanilla server behavior respectively. Evaluate selected crates for version coverage, dependency footprint, and license; none is a prerequisite for the edge. |

**First slice:** Start with Tokio and compare a Pingora TCP adapter on the same status, online-mode login, and tunnel path. Adopt Pingora if its lifecycle and networking primitives remove code or improve measured results. Measure whole-instance memory, tail latency, and reconnect bursts against Gate, with 512 MiB and then 256 MiB as test points. Preserve protocol behavior before treating a smaller footprint as a win.
