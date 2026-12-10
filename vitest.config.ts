import { defineConfig } from "vitest/config";

// One runner for every TypeScript test, started on Bun (`bun run test` is `bun --bun vitest run`), with Effect's own
// test helpers from @effect/vitest: `it.effect` provides TestClock, TestConsole and a Scope per test.
export default defineConfig({
  test: { include: ["**/*.test.ts"], exclude: ["**/node_modules/**"] },
});
