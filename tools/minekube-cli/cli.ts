#!/usr/bin/env bun
// The `mk` (`minekube`) executable: runs the commands of `commands.ts` with the services they need.
import { BunRuntime, BunServices, BunSocket } from "@effect/platform-bun";
import { Console, Effect, Layer, Runtime, Schema } from "effect";
import { CliError, Command } from "effect/cli";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { command } from "./commands.ts";
import { installation } from "./installation.ts";

/** A failure `mk` expects, such as a refusal from the registry, already told as one line. */
class Told extends Schema.TaggedError<Told, { readonly brand: unique symbol }>()("Told", {}) {
  readonly [Runtime.errorReported] = false;
}

const tell = (error: unknown): Effect.Effect<never, Told | CliError.CliError> =>
  CliError.isCliError(error)
    ? Effect.fail(error)
    : Console.error(error instanceof Error ? error.message : globalThis.String(error)).pipe(Effect.andThen(Effect.fail(Told.make({}))));

installation.pipe(
  Effect.flatMap((current) =>
    Command.run(command, { version: current._tag === "Release" ? `${current.manifest.version} (build ${current.manifest.build})` : "0.1.0 (checkout)" })
  ),
  Effect.catch(tell),
  Effect.provide([
    Digest.layerWebCrypto,
    FetchHttpClient.layer,
    Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
    BunSocket.layerWebSocketConstructor,
  ]),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
