# Test runners for Effect code on Bun and Workers

Date: 2026-12-10. Bun 1.4.4, Vitest 5.1.2, @effect/vitest 4.2.1, effect 4.2.1, @cloudflare/vitest-plugin 1.10.3, alchemy and @alchemy.run/test 2.0.0-beta.88, on macOS arm64. The spike project was not kept; what is cheap to repeat lives on as tests in this folder (`EffectVitest.test.ts`, `BunUnixSocket.test.ts`).

## Vitest on Bun

`bun --bun vitest run` runs every test in the Bun runtime (a test printed `bun 1.4.4`): `Bun.serve` on a Unix socket, `TestClock` through `it.effect`, and `it.effect.fails`, which passes while its body fails and fails the run with "Expect test to fail" once it passes. A run of a few tests takes 0.3 to 0.5 s.

Effect develops v4 with Vitest and ships `@effect/vitest`; every 4.x version of it requires Vitest 5.

## One test in Bun and in workerd

`@cloudflare/vitest-pool-workers` (0.23.0) is deprecated, renamed to `@cloudflare/vitest-plugin`, which accepts Vitest 4 and 5. With two Vitest projects, one test file ran in Bun and inside workerd (`navigator.userAgent` was `Cloudflare-Workers`): Ed25519 through WebCrypto, Schema and TestClock in both. The workerd project starts in about 2 s.

## Alchemy's harness

`@alchemy.run/test` builds on Vitest 5 and @effect/vitest 4.2 (its peer dependencies). `Test.make({ providers: Cloudflare.providers(), dev: true })` with a local state store deployed a Worker into a local workerd, the test called its URL (`http://localhost:1337`) and got its answer, and `destroy` removed it: 2.6 s, nothing in the cloud. Under Bun it needs `@effect/platform-node` installed. Its bundled workerd accepts compatibility dates up to its own build (2026-11-24 here), not later. Its `test` offers `skip`, `skipIf`, `only` and `todo`, but no `fails`.
