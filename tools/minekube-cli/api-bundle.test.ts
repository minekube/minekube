/**
 * workerd's config as `mk` writes it for the local API, run by the workerd of this checkout: a Worker of a small
 * bundle, its source in a Cap'n Proto string, answering on 127.0.0.1 alone as on a machine without IPv6, and on
 * `[::1]` too where the machine has it.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path, Schedule, type Scope, String } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type ApiBundle, checkoutWorkerd, ipv6Loopback, workerdConfig } from "./api-bundle.ts";

const root = `${import.meta.dir}/../..`;

/** What the Worker answers: every character Cap'n Proto escapes differently from JSON, and some it does not. */
const answer = "quote \" backslash \\ newline \n tab \t bell \u0007 delete \u007f umlaut ä emoji 🧱";

const bundle: ApiBundle = {
  workerd: "",
  entry: "api",
  services: [{
    name: "api",
    worker: {
      compatibilityDate: "2026-08-31",
      // Its source has quotes, a backslash, a tab and newlines too.
      modules: [{ name: "main.js", esModule: "// \"main\"\t\\ the answer\nexport default { fetch: (_request, env) => new Response(env.ANSWER) };\n" }],
      bindings: [{ name: "ANSWER", text: answer }],
    },
  }],
  disks: [{ name: "storage", path: "" }],
  extensions: [],
};

const freePort = Effect.sync(() => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  probe.stop(true);
  return probe.port;
});

/** What `url` answers once it does, within 10 s. */
const fetched = (url: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(url)).pipe(
    Effect.flatMap((response) => response.text),
    Effect.retry(Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
  );

/** Whether something answers at `url` within a second. */
const answers = (url: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(url)).pipe(
    Effect.timeout("1 second"),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** workerd serving `bundle` on a free port, `ipv6` as given, until the scope closes. */
const serve = Effect.fn("serve")(function* (ipv6: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const state = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-workerd-" });
  const port = yield* freePort;
  const config = path.join(state, "workerd.capnp");
  const text = yield* workerdConfig(bundle, { port, state, operators: "[]", ipv6 });
  yield* fs.writeFileString(config, text);
  const { binary } = yield* checkoutWorkerd(root);
  yield* spawner.spawn(ChildProcess.make(binary, ["serve", "--experimental", config], { cwd: state, stdin: "ignore", stdout: "inherit", stderr: "inherit" }));
  return { port, text };
});

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | HttpClient.HttpClient | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide([BunServices.layer, FetchHttpClient.layer])));

describe("the local API's workerd config", () => {
  test("listens on 127.0.0.1 alone without IPv6, and localhost reaches it there", () =>
    run(Effect.gen(function* () {
      const { port, text } = yield* serve(false);
      const v4 = yield* fetched(`http://127.0.0.1:${port}/`);
      const local = yield* fetched(`http://localhost:${port}/`);
      const v6 = yield* answers(`http://[::1]:${port}/`);
      expect(text).toContain(`"127.0.0.1:${port}"`);
      expect(text).not.toContain("[::1]");
      expect(v4).toBe(answer);
      expect(local).toBe(answer);
      expect(v6).toBe(false);
    })), 30_000);

  test("listens on [::1] too where the machine has IPv6 loopback", () =>
    run(Effect.gen(function* () {
      const ipv6 = yield* ipv6Loopback;
      const { port, text } = yield* serve(ipv6);
      const v4 = yield* fetched(`http://127.0.0.1:${port}/`);
      const v6 = ipv6 ? yield* fetched(`http://[::1]:${port}/`) : answer;
      expect(text).toContain(`"127.0.0.1:${port}"`);
      expect(String.includes(`"[::1]:${port}"`)(text)).toBe(ipv6);
      expect(v4).toBe(answer);
      expect(v6).toBe(answer);
    })), 30_000);
});
