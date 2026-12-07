#!/usr/bin/env bun
// The `mk` (`minekube`) executable: runs the commands of `commands.ts` with the services they need.
import { BunRuntime, BunServices, BunSocket } from "@effect/platform-bun";
import { Console, Effect, Layer, Runtime, Schema } from "effect";
import { CliError, Command } from "effect/cli";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClientError } from "effect/http";
import { command } from "./commands.ts";
import { installation } from "./installation.ts";

/** A failure `mk` expects, such as a refusal from the API, already told as one line. */
class Told extends Schema.TaggedError<Told, { readonly brand: unique symbol }>()("Told", {}) {
  readonly [Runtime.errorReported] = false;
}

/** What to say when a request got no answer at all: most often, no API runs at the default, local URL. */
const unreachable = (url: string) => {
  const target = URL.parse(url);
  if (target === null) return `Can't reach the Minekube API at ${url}.`;
  const local = target.hostname === "localhost" || target.hostname === "127.0.0.1" || target.hostname === "[::1]";
  return local
    ? `No Minekube API answers at ${target.origin}, the local one (mk dev and mk api start it).\n` +
      "For a hosted API, pass --api <url>, set MINEKUBE_API, or name api in vite.config.ts. The hub shows its full mk login command."
    : `Can't reach the Minekube API at ${target.origin}. Check the URL and your connection.`;
};

const message = (error: unknown) =>
  error instanceof HttpClientError.HttpClientError && error.reason._tag === "TransportError"
    ? unreachable(error.reason.request.url)
    : error instanceof Error
    ? error.message
    : globalThis.String(error);

const tell = (error: unknown): Effect.Effect<never, Told | CliError.CliError> =>
  CliError.isCliError(error) ? Effect.fail(error) : Console.error(message(error)).pipe(Effect.andThen(Effect.fail(Told.make({}))));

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
