# Bedrock

**Ownership:** The hosted adapter belongs to the private stack. [Geyserite](https://github.com/minekube/geyserite) stays independent as the Rust Bedrock-to-Java translator, with its source pinned at [`vendor/geyserite`](../../vendor/geyserite). [GeyserLite](https://github.com/minekube/geyserlite) is the current native baseline and remains independently usable.

**Target:** Keep RakNet and NetherNet gameplay on the Fly data plane. Keep the active WebRTC session and UDP endpoint together. Cloudflare may handle NetherNet HTTP signaling when stock clients can reach it on the supported public port and the answer still routes to the owning game instance. Preserve Bedrock identity and the existing downstream Java contract.

**First slice:** Evaluate [the Rust NetherNet library](https://github.com/bedrock-crustaceans/nethernet) for Geyserite, then prove a current stock Bedrock join through the existing Gate/Connect backend. Run the same gameplay workload against GeyserLite and Geyserite, checking identity, latency, CPU throttling, and sustained play before changing runtime or VM size.
