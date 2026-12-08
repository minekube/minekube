import { Array, Clock, Console, Effect, FileSystem, Option, Path, Record, Schedule, Schema, Stream, String } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { DownloadFailed, home, installArchive, installation, platform, releaseFile, requireGlibc } from "./installation.ts";

/**
 * The Minekube API on this machine runs in workerd from a bundle: the Worker `apps/platform/api` defines, as Alchemy runs it
 * locally, without Alchemy. A release downloads the bundle (`minekube-api.json`, which `release.ts` builds) and
 * workerd for its platform from npm, both checked; a checkout builds the bundle from its sources the same way, once
 * per change, and runs the workerd Alchemy depends on. `mk` writes the rest of workerd's config: where the state
 * lives, the port and the operators.
 */

/** A part of workerd's config as JSON, its fields named as in `workerd.capnp`. */
type Json = Schema.Json;
type JsonObject = Schema.JsonObject;

/** The API Worker and what it needs of Alchemy's local runtime, for workerd. */
export const ApiBundle = Schema.Struct({
  /** The workerd release it was built with. */
  workerd: Schema.String,
  /** The service the API's sockets serve: the Worker. */
  entry: Schema.String,
  /** The Worker and the Workers its bindings reach (the local R2 bucket), as workerd services. */
  services: Schema.Array(Schema.Struct({ name: Schema.String, worker: Schema.JsonObject })),
  /** The directories those keep their state in, relative to the API's state directory. */
  disks: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  /** The internal modules their bindings wrap (the rate limit). */
  extensions: Schema.Array(Schema.JsonObject),
});
export type ApiBundle = typeof ApiBundle.Type;
export const ApiBundleJson = Schema.fromJsonString(ApiBundle);

export class ApiBundleFailed extends Schema.TaggedError<ApiBundleFailed, { readonly brand: unique symbol }>()("ApiBundleFailed", { reason: Schema.String }) {
  override get message() {
    return `The API bundle: ${this.reason}`;
  }
}

/** workerd's config as Alchemy's local runtime writes it for `alchemy dev`: the parts the bundle takes. */
const AlchemyConfig = Schema.Struct({
  services: Schema.Array(Schema.Struct({
    name: Schema.String,
    worker: Schema.optional(Schema.JsonObject),
    disk: Schema.optional(Schema.Struct({ path: Schema.String })),
  })),
  extensions: Schema.optional(Schema.Array(Schema.JsonObject)),
});
type AlchemyConfig = typeof AlchemyConfig.Type;
const AlchemyConfigJson = Schema.fromJsonString(AlchemyConfig);

/**
 * A binding of a local R2 bucket as Alchemy's local runtime writes it: to its registry proxy (`ExternalStorage`),
 * which finds the process that owns the bucket's storage and hands over to that process's R2 Worker (`service`), with
 * the bucket's name.
 */
const ProxiedR2Binding = Schema.Struct({
  name: Schema.String,
  r2Bucket: Schema.Struct({
    name: Schema.String,
    props: Schema.Struct({
      json: Schema.fromJsonString(Schema.Struct({ service: Schema.String, props: Schema.Struct({ bucketName: Schema.String }) })),
    }),
  }),
});

/** A binding of a local R2 bucket in the bundle: straight to the R2 Worker, given the bucket's name. */
const R2Binding = Schema.Struct({
  name: Schema.String,
  r2Bucket: Schema.Struct({ name: Schema.String, props: Schema.Struct({ json: Schema.fromJsonString(Schema.Struct({ bucketName: Schema.String })) }) }),
});
/** The API Worker as Alchemy runs it: the parts the bundle keeps; Alchemy's outbound and cache stay out. */
const AlchemyWorker = Schema.Struct({
  compatibilityDate: Schema.String,
  compatibilityFlags: Schema.optional(Schema.Array(Schema.String)),
  modules: Schema.Array(Schema.JsonObject),
  bindings: Schema.Array(Schema.JsonObject),
  durableObjectNamespaces: Schema.Array(Schema.JsonObject),
  durableObjectStorage: Schema.Struct({ localDisk: Schema.String }),
});

const isList = (value: Json | undefined): value is Schema.JsonArray => Array.isArray(value);
const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !isList(value);

/** The services a Worker refers to: those its bindings call or store in, and where its Durable Objects live. */
const referencedServices = (value: Json): ReadonlyArray<string> => {
  if (isList(value)) return Array.flatMap(value, referencedServices);
  if (!isObject(value)) return [];
  return Array.flatMap(Record.toEntries(value), ([key, field]) => {
    if (key === "localDisk" && typeof field === "string") return [field];
    if ((key === "service" || key === "r2Bucket") && isObject(field) && typeof field.name === "string") return [field.name];
    return referencedServices(field);
  });
};

/**
 * The bundle from Alchemy's config: its Worker (`user-worker`) with fixed names for what it stores (its Durable
 * Objects, its buckets), so every build keeps the state of the one before; the Workers it reaches; their disks.
 */
const bundleOf = Effect.fn("bundleOf")(function* (config: AlchemyConfig, workerd: string) {
  const path = yield* Path.Path;
  const entry = "user-worker";
  const services = new Map(Array.map(config.services, (service) => [service.name, service] as const));
  const found = services.get(entry)?.worker;
  if (found === undefined) return yield* ApiBundleFailed.make({ reason: `alchemy dev ran no ${entry}` });
  const worker = yield* Schema.decodeUnknownEffect(AlchemyWorker)(found);
  const bindings = yield* Effect.forEach(
    // The API's settings are mk's to bind (`workerdConfig`).
    Array.filter(worker.bindings, (binding) => !(typeof binding.name === "string" && String.startsWith(binding.name, "MINEKUBE_"))),
    // The bundle has no registry: a bucket's binding goes to the R2 Worker itself, the bucket named as the binding, so
    // every build keeps the bundles of the one before.
    (binding) =>
      "r2Bucket" in binding
        ? Effect.flatMap(Schema.decodeUnknownEffect(ProxiedR2Binding)(binding), (r2) =>
          Schema.encodeEffect(R2Binding)({ name: r2.name, r2Bucket: { name: r2.r2Bucket.props.json.service, props: { json: { bucketName: r2.name } } } }))
        : Effect.succeed(binding),
    { concurrency: 1 },
  );
  const namespaces = yield* Effect.forEach(worker.durableObjectNamespaces, (namespace) =>
    typeof namespace.className === "string"
      ? Effect.succeed({ ...namespace, uniqueKey: `minekube-api-${namespace.className}` })
      : ApiBundleFailed.make({ reason: "alchemy dev names a Durable Object namespace without its class" }), { concurrency: 1 });
  const api: JsonObject = {
    compatibilityDate: worker.compatibilityDate,
    ...(worker.compatibilityFlags === undefined ? {} : { compatibilityFlags: worker.compatibilityFlags }),
    modules: worker.modules,
    bindings,
    durableObjectNamespaces: namespaces,
    durableObjectStorage: worker.durableObjectStorage,
  };
  // Every service the Worker reaches, and those reach: Workers go into the bundle, disks become directories of the
  // state; anything else (a process of Alchemy's) mk cannot run.
  const root = services.get(worker.durableObjectStorage.localDisk)?.disk?.path;
  if (root === undefined) return yield* ApiBundleFailed.make({ reason: `alchemy dev stores the Durable Objects in no disk service` });
  const workers: Array<{ readonly name: string; readonly worker: JsonObject }> = [{ name: entry, worker: api }];
  const disks: Array<{ readonly name: string; readonly path: string }> = [];
  const pending = [...referencedServices(api)];
  const seen = new Set([entry]);
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (seen.has(name)) continue;
    seen.add(name);
    const service = services.get(name);
    if (service?.worker !== undefined) {
      workers.push({ name, worker: service.worker });
      pending.push(...referencedServices(service.worker));
    } else if (service?.disk !== undefined) {
      disks.push({ name, path: path.relative(root, service.disk.path) });
    } else {
      return yield* ApiBundleFailed.make({ reason: `the Worker needs ${name}, which runs only under alchemy dev` });
    }
  }
  return { workerd, entry, services: workers, disks, extensions: config.extensions ?? [] } satisfies ApiBundle;
});

/** npm's name of this machine's platform in workerd's packages (`@cloudflare/workerd-<name>`). */
export const npmPlatform = (of: string): string | undefined => npmPlatforms[of];
const npmPlatforms: { readonly [platform: string]: string } = {
  "macos-aarch64": "darwin-arm64",
  "macos-x86_64": "darwin-64",
  "linux-aarch64": "linux-arm64",
  "linux-x86_64": "linux-64",
  "windows-x86_64": "windows-64",
};


/** The workerd binary in its package, `bin/workerd` (`workerd.exe` on Windows). */
const binaryName = (of: string) => (String.startsWith(of, "windows") ? "workerd.exe" : "workerd");

/** The `workerd` package Alchemy runs in the checkout at `root`: its version, and its binary for this machine. */
export const checkoutWorkerd = Effect.fn("checkoutWorkerd")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = npmPlatform(platform);
  if (name === undefined) return yield* ApiBundleFailed.make({ reason: `workerd runs on no ${platform}` });
  const resolved = yield* Effect.try({
    try: () => {
      const cloudflare = Bun.resolveSync("@alchemy.run/cloudflare/package.json", path.join(root, "apps/platform/api"));
      const runtime = Bun.resolveSync("@alchemy.run/cloudflare-runtime/package.json", path.dirname(cloudflare));
      const workerd = Bun.resolveSync("workerd/package.json", path.dirname(runtime));
      const binary = Bun.resolveSync(`@cloudflare/workerd-${name}/package.json`, path.dirname(workerd));
      return { workerd, binary: path.join(path.dirname(binary), "bin", binaryName(platform)) };
    },
    catch: (cause) => ApiBundleFailed.make({ reason: `this checkout has no workerd for ${platform} (${globalThis.String(cause)}): run bun install` }),
  });
  const { version } = yield* fs.readFileString(resolved.workerd).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))),
  );
  return { version, binary: resolved.binary };
});

/** A port nothing listens on now. */
const freePort = Effect.sync(() => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  probe.stop(true);
  return probe.port;
});

/**
 * Builds the API bundle from the checkout at `root`: `alchemy dev` bundles the Worker and writes the config it would
 * run workerd with (WORKERD_DUMP_CONFIG), here with no workerd to start, and is stopped; the bundle is taken from that
 * config (`bundleOf`).
 */
export const buildApiBundle = Effect.fn("buildApiBundle")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const app = path.join(root, "apps/platform/api");
  const { version } = yield* checkoutWorkerd(root);
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-api-bundle-" });
  const dump = path.join(scratch, "config");
  const log = path.join(scratch, "alchemy.log");
  // None of this shell's MINEKUBE_ settings, which Alchemy would bind into the Worker.
  const env = Record.filter(process.env, (_, key) => !String.startsWith(key, "MINEKUBE_"));
  const port = yield* freePort;
  const alchemy = yield* spawner.spawn(ChildProcess.make(
    path.join(app, "node_modules/.bin/alchemy"),
    ["dev", path.join(app, "api.run.ts"), "--stage", "bundle", "--no-input"],
    {
      cwd: scratch,
      env: {
        ...env,
        DO_NOT_TRACK: "1",
        // No Cloudflare account of this machine goes into the bundle.
        CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000000",
        MINEKUBE_API_PORT: `${port}`,
        WORKERD_DUMP_CONFIG: dump,
        ALCHEMY_WORKERD_PATH: path.join(scratch, "no-workerd"),
      },
      extendEnv: false,
      stdin: "ignore",
      killSignal: "SIGINT",
      forceKillAfter: "10 seconds",
    },
  ));
  yield* Effect.forkScoped(Stream.run(alchemy.all, fs.sink(log)));
  const written = Effect.flatMap(fs.readDirectory(dump).pipe(Effect.orElseSucceed(() => [])), (files) =>
    Effect.fromOption(Array.findFirst(files, (file) => String.endsWith(file, ".json"))));
  const file = yield* written.pipe(
    Effect.retry(Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: "3 minutes" }))),
    Effect.catch(() =>
      Effect.flatMap(fs.readFileString(log).pipe(Effect.orElseSucceed(() => "")), (output) =>
        ApiBundleFailed.make({ reason: `alchemy dev wrote no workerd config in 3 minutes:\n${output}` }))),
  );
  // Written whole right before workerd would start, which then fails to: nothing more comes.
  yield* alchemy.kill({ killSignal: "SIGINT", forceKillAfter: "10 seconds" }).pipe(Effect.ignore);
  const config = yield* fs.readFileString(path.join(dump, file)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(AlchemyConfigJson)));
  return yield* bundleOf(config, version);
}, Effect.scoped);

/** What the checkout's bundle is built from: a change to any of these builds it again. */
const bundleSources = ["apps/platform/api/api.run.ts", "apps/platform/api/package.json", "apps/platform/api/src/**", "packages/platform/network/package.json", "packages/platform/network/src/**", "bun.lock", "apps/cli/api-bundle.ts"];

/** The checkout's bundle, built once per change of its sources into the cache of the Minekube home. */
const checkoutBundle = Effect.fn("checkoutBundle")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasher = new Bun.CryptoHasher("sha256");
  for (const pattern of bundleSources) {
    const files = yield* Effect.promise(() => globalThis.Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: true })));
    for (const file of Array.sort(files, String.Order)) {
      const bytes = yield* fs.readFile(path.join(root, file));
      hasher.update(file);
      hasher.update(bytes);
    }
  }
  const minekubeHome = yield* home;
  const digest = hasher.digest("hex");
  const file = path.join(minekubeHome, "cache", `minekube-api-${String.slice(digest, 0, 16)}.json`);
  if (yield* fs.exists(file)) return file;
  const started = yield* Clock.currentTimeMillis;
  yield* Console.log("Building the API bundle");
  const bundle = yield* buildApiBundle(root);
  const json = yield* Schema.encodeEffect(ApiBundleJson)(bundle);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  // Written beside its place and renamed, so a bundle in the cache is always whole.
  const partial = `${file}.${process.pid}`;
  yield* fs.writeFileString(partial, json);
  yield* fs.rename(partial, file);
  const now = yield* Clock.currentTimeMillis;
  yield* Console.log(`Built the API bundle in ${((now - started) / 1000).toFixed(1)} s`);
  return file;
});

/** The API bundle matching this CLI: built from the checkout, or the release's `minekube-api.json`. */
export const apiBundle = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const current = yield* installation;
  const file = current._tag === "Checkout" ? yield* checkoutBundle(current.root) : yield* releaseFile(current.manifest, "minekube-api.json");
  return yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ApiBundleJson)));
});

/** The oldest glibc the Linux builds of workerd run on (the newest `GLIBC_` version their binary needs). */
export const workerdGlibc = [2, 35] as const;

/**
 * workerd for this machine: in a checkout the one Alchemy runs; for a release the manifest's, from npm, checked
 * against npm's SHA-512 and unpacked once into the cache.
 */
export const workerdBinary = Effect.gen(function* () {
  const current = yield* installation;
  yield* requireGlibc("workerd, which runs the local Minekube API,", workerdGlibc);
  if (current._tag === "Checkout") return (yield* checkoutWorkerd(current.root)).binary;
  const path = yield* Path.Path;
  const { version, platforms } = current.manifest.workerd;
  const what = `workerd ${version}`;
  const minekubeHome = yield* home;
  const download = platforms[platform];
  if (download === undefined) return yield* DownloadFailed.make({ what, reason: `Cloudflare builds none for ${platform}` });
  // The package's `bin`, which holds the binary only.
  return yield* installArchive({
    what,
    url: download.url,
    checksum: { sha512: download.sha512 },
    size: download.size,
    target: path.join(minekubeHome, "cache", `workerd-${version}`),
    ready: binaryName(platform),
    inside: (unpacked) => Effect.succeed(path.join(unpacked, "package/bin")),
  });
});

const NpmVersion = Schema.Struct({ dist: Schema.Struct({ tarball: Schema.String, integrity: Schema.String }) });

/** workerd `version` for every platform a release supports: npm's tarball of each, with npm's SHA-512 and its size. */
export const workerdDownloads = Effect.fn("workerdDownloads")(function* (version: string) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const entries = yield* Effect.forEach(Record.keys(npmPlatforms), (of) =>
    Effect.gen(function* () {
      const response = yield* client.get(`https://registry.npmjs.org/@cloudflare/workerd-${npmPlatform(of)}/${version}`);
      const { dist } = yield* HttpClientResponse.schemaBodyJson(NpmVersion)(response);
      const sri = /^sha512-(.+)$/.exec(dist.integrity)?.[1];
      if (sri === undefined) return yield* DownloadFailed.make({ what: `workerd ${version}`, reason: `npm names no SHA-512 for ${dist.tarball}` });
      // npm answers a HEAD without the size: its first byte, with the size in the range of the answer.
      const first = yield* client.execute(HttpClientRequest.get(dist.tarball).pipe(HttpClientRequest.setHeader("Range", "bytes=0-0")));
      const size = Number(/\/(\d+)$/.exec(first.headers["content-range"] ?? "")?.[1]);
      if (!Number.isFinite(size)) return yield* DownloadFailed.make({ what: `workerd ${version}`, reason: `npm names no size for ${dist.tarball}` });
      return [of, { url: dist.tarball, sha512: Buffer.from(sri, "base64").toString("hex"), size }] as const;
    }), { concurrency: 5 });
  return { version, platforms: Record.fromEntries(entries) };
});

/** A character of a Cap'n Proto string: C's escapes, as Cap'n Proto knows those and not JSON's `\u`. */
const escaped = (char: string) => {
  const code = Option.getOrElse(String.charCodeAt(char, 0), () => 0);
  if (char === "\\" || char === "\"") return `\\${char}`;
  if (char === "\n") return "\\n";
  if (char === "\t") return "\\t";
  return code < 0x20 || code === 0x7f ? `\\x${String.padStart(code.toString(16), 2, "0")}` : char;
};

/** Cap'n Proto text of `value`: workerd reads its config as Cap'n Proto, of which JSON is all but the syntax. */
const capnp = (value: Json): string => {
  if (typeof value === "string") return `"${Array.join(Array.map(globalThis.Array.from(value), escaped), "")}"`;
  if (typeof value === "number" || typeof value === "boolean") return `${value}`;
  if (value === null) return "void";
  if (isList(value)) return `[${Array.join(Array.map(value, capnp), ", ")}]`;
  if (isObject(value)) return `(${Array.join(Array.map(Record.toEntries(value), ([key, field]) => `${key} = ${capnp(field)}`), ", ")})`;
  return "void";
};

/**
 * Whether this machine has IPv6 loopback: a listener on `[::1]` binds. Without it, as in a container with IPv6 off,
 * `localhost` is 127.0.0.1 only, and workerd fails to start on a socket it cannot bind.
 */
export const ipv6Loopback = Effect.try({
  try: () => Bun.listen({ hostname: "::1", port: 0, socket: { data: () => undefined } }).stop(true),
  catch: () => "no IPv6 loopback",
}).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

/**
 * workerd's config for the API of `bundle` on `port`, its state in `state`, trusting `operators`
 * (`MINEKUBE_OPERATORS`, as JSON), with the API's other `settings`, as a test sets them. It listens on 127.0.0.1, and on
 * `[::1]` too where `ipv6` says the machine has it, so `localhost` reaches it whichever of the two a client tries first.
 */
export const workerdConfig = Effect.fn("workerdConfig")(function* (bundle: ApiBundle, options: {
  readonly port: number;
  readonly state: string;
  readonly operators: string;
  readonly ipv6: boolean;
  readonly settings?: Readonly<Record<string, string>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const disk of bundle.disks) yield* fs.makeDirectory(path.join(options.state, disk.path), { recursive: true });
  const services: ReadonlyArray<JsonObject> = [
    ...Array.map(bundle.services, ({ name, worker }) =>
      name === bundle.entry && isList(worker.bindings)
        ? {
          name,
          worker: {
            ...worker,
            bindings: [
              ...worker.bindings,
              { name: "MINEKUBE_OPERATORS", text: options.operators },
              ...Array.map(Record.toEntries(options.settings ?? {}), ([setting, text]) => ({ name: setting, text })),
            ],
          },
        }
        : { name, worker }),
    ...Array.map(bundle.disks, ({ name, path: relative }) => ({ name, disk: { path: path.join(options.state, relative), writable: true } })),
    // The internet, for a trust rule's issuer, and this machine, for one at another local API; not the LAN.
    { name: "internet", network: { allow: ["public", "local"], tlsOptions: { trustBrowserCas: true } } },
  ];
  const addresses = options.ipv6 ? [`127.0.0.1:${options.port}`, `[::1]:${options.port}`] : [`127.0.0.1:${options.port}`];
  const sockets = Array.map(addresses, (address, index) => ({ name: `http${index}`, address, service: { name: bundle.entry } }));
  const config: JsonObject = { services, sockets, extensions: bundle.extensions };
  return `using Workerd = import "/workerd/workerd.capnp";\n\nconst config :Workerd.Config = ${capnp(config)};\n`;
});
