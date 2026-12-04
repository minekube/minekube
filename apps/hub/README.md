# Hub

**Ownership:** Private product code. [Minekube Hub](https://github.com/minekube/hub) is the existing in-game browser.

**Target:** Keep the hub as a normal Minecraft backend with its existing connector. Move web-facing catalogue and discovery APIs to Cloudflare alongside Connect. The gameplay hub stays on a game host; a Rust server or a smaller lobby is worth evaluating when it can keep the existing UX and actually simplify hosting.

**First slice:** Route a real client from the edge into the existing hub and from the hub to a selected endpoint. Preserve the difference between a temporary routing failure and an explicit endpoint rejection.
