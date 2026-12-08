import { BunHttpServer } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { type Duration, Effect, FileSystem, Layer, Path, Schedule } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

/** A daemon in this process, for the oracle clients of the e2e tests. */
export const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/**
 * A client named `name` on the dev server running the bundles `entries` (relative to this package),
 * removed when the Scope closes. `ready(file)` waits until the client wrote `minekube/oracle/<file>`
 * and fails as soon as the client exits.
 */
export const client = Effect.fn("client")(function* (name: string, entries: string | ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = path.resolve(import.meta.dir, "..");
  const bundles: Record<string, string> = {};
  for (const entry of typeof entries === "string" ? [entries] : entries) {
    bundles[`view-${path.basename(entry, ".ts")}`] = yield* Vite.bundle({ root: project, entry: path.join(project, entry), prelude: "@minekube/client/prelude" });
  }
  const api = yield* HttpApiClient.make(Api);
  const { server } = yield* devAddresses;
  const created = yield* Effect.acquireRelease(
    api.clients.create({ payload: { name, server: `localhost:${server.port}`, bundles } }),
    () => Effect.ignore(api.clients.remove({ params: { name } })),
  );
  const oracle = path.join(created.directory, "minekube/oracle");
  const ready = (file: string, timeout: Duration.Input = "4 minutes") =>
    Effect.gen(function* () {
      const { state, message } = yield* api.clients.get({ params: { name } });
      if (state === "exited" || state === "failed") return yield* Effect.die(new Error(`the client ${state}: ${message}`));
      if (!(yield* fs.exists(path.join(oracle, file)))) return yield* Effect.fail("not written yet");
    }).pipe(Effect.retry(Schedule.spaced("1 second")), Effect.timeout(timeout));
  return { api, directory: created.directory, oracle, ready };
});
