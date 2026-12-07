# @minekube/runtime

What every runtime gives a bundle, beneath each platform's SDK: `Host`, `Bundle.make` (the lifecycle), `Jvm`, `Instance.token`, `Mount.mount` (a component under the `Supervisor`, which restarts it on failure, recorded by `Recording`, on the `Tree` host), `Sleep`, `testing` (`decodeRecording`), and the `prelude`.

- **The Effect way first** (root `AGENTS.md`). An Effect service every platform needs the same way, such as the clock and scheduling on the bundle thread or the scope a revision owns, belongs here, so the platform SDKs provide it underneath and game code stays plain Effect.
- `Jvm.attempt` and `Jvm.acquire` are the only way through Java's obligations that the generator marks (`Throws`, `Resource`); the probe proves them on the server.
- A missing Web global goes into the `prelude`, backed by the JDK, for every bundle: timers, `TextEncoder`, `URL`, `AbortController`, `WebSocket` and `fetch` on `java.net.http`. `URL`, `Headers`, `FormData` and abort run the web-platform-tests vendored in `test/wpt`.
- `Instance.token` is a JWT the connector signs with the instance key (`Host.instanceToken`, runtime-core's `Instance`); `tools/minekube-cli/instance-token.test.ts` verifies one with `jose` against a local Minekube API.
