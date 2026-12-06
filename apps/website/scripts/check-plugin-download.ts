/**
 * The Connect plugin download behind the old developers site (`bun run check:plugin-download [url]`): the URL
 * redirects at least once and ends at a real jar, checked with a 4-byte range request so nothing is downloaded.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, Option, Schema, String } from "effect";
import { CheckFailed } from "./Check.ts";

const minimumJarBytes = 1_000_000;
const allowedContentTypes: ReadonlySet<string> = new Set(["application/java-archive", "application/octet-stream", "application/zip"]);
const hex = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.padStart(2, "0")(byte.toString(16))), "");
const encodeSummary = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

Effect.gen(function* () {
  const url = Option.getOrElse(Array.get(Bun.argv, 2), () => "https://developers.minekube.com/connect/download");
  // The redirect count and the final URL are what this checks, which only the platform's fetch reports.
  // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- HttpClient does not expose whether a redirect was followed
  const response = yield* Effect.tryPromise({ try: () => fetch(url, { headers: { range: "bytes=0-3" }, redirect: "follow" }), catch: (cause) => CheckFailed.make({ message: `${url}: ${globalThis.String(cause)}` }) });
  if (response.status !== 206) return yield* CheckFailed.make({ message: `expected final HTTP 206 range response, got ${response.status}` });

  const contentType = Option.map(Option.fromNullOr(response.headers.get("content-type")), (value) => String.trim(String.split(value, ";")[0] ?? ""));
  if (Option.isNone(contentType) || !allowedContentTypes.has(contentType.value)) {
    return yield* CheckFailed.make({ message: `expected jar content type, got ${Option.getOrElse(contentType, () => "missing")}` });
  }

  const contentRange = response.headers.get("content-range");
  const totalBytes = Option.getOrElse(
    Option.flatMap(String.match(/^bytes 0-3\/(\d+)$/)(contentRange ?? ""), (m) => Option.fromUndefinedOr(m[1])),
    () => "",
  );
  const total = globalThis.Number.parseInt(totalBytes, 10);
  if (!globalThis.Number.isSafeInteger(total) || total < minimumJarBytes) {
    return yield* CheckFailed.make({ message: `expected jar size of at least ${minimumJarBytes} bytes, got ${contentRange ?? "missing content-range"}` });
  }

  const body = yield* Effect.promise(() => response.arrayBuffer());
  const bytes = new Uint8Array(body);
  if (bytes.length !== 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return yield* CheckFailed.make({ message: `expected PK jar magic, got ${bytes.length > 0 ? hex(bytes) : "no bytes"}` });
  }
  if (!response.redirected) return yield* CheckFailed.make({ message: "expected at least one HTTP redirect before the final jar response" });

  const summary = yield* encodeSummary({ source: url, finalUrl: response.url, status: response.status, contentType: contentType.value, totalBytes: total, magic: hex(bytes) });
  yield* Console.log(summary);
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
