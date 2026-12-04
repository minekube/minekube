# Connect

**Ownership:** Private monorepo. [Moxy](https://github.com/minekube/moxy) owns the current Go API and WatchService.

**Target:** One TypeScript/Effect Worker for the Connect API, endpoint identity and registration, routing policy, and connector watches. Use hibernating Durable Objects keyed by endpoint to own watch sockets and accept authenticated proposals from the edge. Keep existing Postgres authoritative through Hyperdrive, with fresh reads for credentials and permissions. Publish short-lived public status snapshots so ordinary server-list pings can be answered at the edge.

**Boundary:** Connect coordinates a join. It returns the callback route to the exact edge instance that owns the pending session. The connector opens the gameplay tunnel there. Use an HTTP request with a bounded deadline for proposals; keep reconnect and expiry semantics explicit.

**First slice:** An unchanged connector authenticates, hibernates, wakes for a proposal, and completes a real Java join. Repeat after reconnect, including an explicit rejection and an expired proposal. Use that evidence to decide when the Watch VM and join-path NATS can be retired.
