# Registry

- Which key is in which network, claim codes, and how to reach a network's instances: the Worker `Registry` and the Durable Objects `Directory` and `Network` (`src/Registry.ts`), pure logic in `src/Instances.ts` with tests in `test/`. Design and API in `docs/connector.md`.
- Runs locally on its own: `bun run dev` (workerd on port 4776, local state, no Cloudflare account), which `mk registry` and `mk server --network` start. `infra/network.run.ts` only deploys it.
- The messages it exchanges with connectors and relays are Effect Schemas in `packages/network/src/Registry.ts`; Rust gets them through `packages/connect-wire/registry.schema.json` (generated, never edited).
- Its HTTP API is `RegistryApi` (`packages/network/src/RegistryApi.ts`), an Effect `HttpApi`: the Worker serves it with `HttpApiBuilder`, `mk` calls it with `HttpApiClient`. Who may call what is security middleware (instance signature, relay token, dev token), not checks in handlers. The Rust side speaks the wire by hand, so refusals stay plain text with the status it reads (401, 403, 404 for `/v1/route`). `GET /v1/connect` is a WebSocket, which `HttpApi` cannot declare: a plain `HttpRouter` route next to the API.
- Akua's rules: the Worker holds no state, each object owns its state transactionally, the Worker calls one object per step and never one object through another.
