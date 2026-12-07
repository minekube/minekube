/**
 * A Kubernetes API server of the tests' own (Bun.serve), as much of one as the host uses: objects by path, server-side
 * apply (the applied object replaces what the host owns, status stays), create, replace with `resourceVersion`, merge
 * patches, label selectors of equality terms, deletes and watches. A StatefulSet controller of its own keeps
 * `<name>-0` there while the StatefulSet has a replica; a pod whose StatefulSet goes is deleted after `podGrace`.
 */
import { Array, DateTime, Effect, Option, Record, Schema, String } from "effect";

/** JSON as plain types (Schema's are interfaces, which a spread may not copy). */
type Json = null | number | boolean | string | ReadonlyArray<Json> | JsonObject;
type JsonObject = { readonly [key: string]: Json };

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const encodeOption = Schema.encodeOption(Schema.fromJsonString(Schema.Json));
const encodeJson = (value: Json) => Option.getOrElse(encodeOption(value), () => "null");

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
/** `value[key]` when `value` is an object. */
export const field = (value: Json | undefined, ...path: ReadonlyArray<string>): Json | undefined =>
  Array.reduce(path, value, (current: Json | undefined, key) => (isObject(current) ? current[key] : undefined));
const text = (value: Json | undefined) => (typeof value === "string" ? value : undefined);
const record = (value: Json | undefined): Readonly<Record<string, string>> =>
  isObject(value) ? Record.fromEntries(Array.flatMap(Record.toEntries(value), ([key, entry]) => (typeof entry === "string" ? [[key, entry] as const] : []))) : {};

/** Deep merge for JSON merge patches: `null` removes a key. */
const merge = (target: Json | undefined, patch: Json): Json => {
  if (!isObject(patch)) return patch;
  const base: Record<string, Json> = isObject(target) ? { ...target } : {};
  for (const [key, value] of Record.toEntries(patch)) {
    if (value === null) delete base[key];
    else base[key] = merge(base[key], value);
  }
  return base;
};

/** Now as the API writes times: whole seconds. */
const nowIso = () => String.replace(/\.\d{3}Z$/u, "Z")(DateTime.formatIso(DateTime.nowUnsafe()));

/** Runs `f` after `millis`, outside of any Effect: the server answers requests of its own. */
const later = (millis: number, f: () => void) => void Effect.runFork(Effect.andThen(Effect.sleep(millis), Effect.sync(f)));

/** A request the fake answered: its method, path, query and body. */
export interface Logged {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: Json | undefined;
}

interface Watcher {
  readonly collection: string;
  readonly selector: Readonly<Record<string, string>>;
  readonly send: (type: string, object: JsonObject) => void;
}

/** `labelSelector=a=b,c=d` as terms. */
const selectorOf = (query: URLSearchParams) =>
  Record.fromEntries(Array.flatMap(String.split(query.get("labelSelector") ?? "", ","), (term) => {
    const [key, value] = String.split(term, "=");
    return key === undefined || key === "" || value === undefined ? [] : [[key, value] as const];
  }));
const matches = (object: JsonObject, selector: Readonly<Record<string, string>>) => {
  const labels = record(field(object, "metadata", "labels"));
  return Array.every(Record.toEntries(selector), ([key, value]) => labels[key] === value);
};

/**
 * `/api/v1/namespaces/ns/pods/name` as its collection (`/api/v1/namespaces/ns/pods`), name and namespace; a list path
 * has no name. Cluster-scoped collections are `namespaces`.
 */
const parse = (path: string) => {
  const parts = Array.filter(String.split(path, "/"), (part) => part !== "");
  const base = parts[0] === "api" ? 2 : 3;
  const scoped = parts[base] === "namespaces" && parts.length > base + 2;
  const namespace = scoped ? parts[base + 1] : undefined;
  const plural = scoped ? parts[base + 2] : parts[base];
  const name = scoped ? parts[base + 3] : parts[base + 1];
  const collection = `/${Array.join(Array.take(parts, scoped ? base + 3 : base + 1), "/")}`;
  return { collection, plural: plural ?? "", namespace, name };
};

export interface FakeKubernetes {
  readonly url: string;
  readonly log: Array<Logged>;
  /** Objects by path. */
  readonly objects: Map<string, JsonObject>;
  /** The object at `path`, if there. */
  readonly at: (path: string) => JsonObject | undefined;
  /** Puts `object` at `path` as if someone else made it. */
  readonly put: (path: string, object: JsonObject) => void;
  /** Sets the status of the pod at `path`, as the kubelet would. */
  readonly setStatus: (path: string, status: JsonObject) => void;
  /** Removes `path`, as an admin might. */
  readonly drop: (path: string) => void;
  /** The status a request whose path, or method and path (`POST /api/…`), starts with the key answers instead, once. */
  readonly failures: Map<string, number>;
  /** Requests whose method and path (`PUT /apis/…`) start with one of these are never answered, as on a dead connection. */
  readonly hang: Set<string>;
  /** How long a deleted pod takes to go, in ms. */
  podGrace: number;
}

/** The fake API server until the scope closes. */
export const fakeKubernetes = Effect.acquireRelease(
  Effect.sync(() => {
    const objects = new Map<string, JsonObject>();
    const log: Array<Logged> = [];
    const watchers = new Set<Watcher>();
    const failures = new Map<string, number>();
    const hang = new Set<string>();
    let version = 1;
    let uids = 0;
    const state = { podGrace: 20 };

    const notify = (collection: string, type: string, object: JsonObject) => {
      for (const watcher of watchers) if (watcher.collection === collection && matches(object, watcher.selector)) watcher.send(type, object);
    };
    const collectionOf = (path: string) => parse(path).collection;
    const store = (path: string, object: JsonObject, type: "ADDED" | "MODIFIED") => {
      version += 1;
      const metadata = isObject(object["metadata"]) ? object["metadata"] : {};
      const stored = { ...object, metadata: { ...metadata, resourceVersion: `${version}` } };
      objects.set(path, stored);
      notify(collectionOf(path), type, stored);
      if (String.includes("/statefulsets/")(path)) controller(path);
      return stored;
    };
    const remove = (path: string) => {
      const object = objects.get(path);
      if (object === undefined) return false;
      objects.delete(path);
      version += 1;
      notify(collectionOf(path), "DELETED", object);
      if (String.includes("/statefulsets/")(path)) controller(path);
      // A namespace takes everything in it along.
      if (String.startsWith("/api/v1/namespaces/")(path) && parse(path).plural === "namespaces") {
        const name = parse(path).name ?? "";
        for (const key of Array.fromIterable(objects.keys())) if (String.includes(`/namespaces/${name}/`)(key)) objects.delete(key);
      }
      return true;
    };
    /** Keeps the pod of a StatefulSet as its replicas say: made at once, gone after the grace period. */
    const controller = (path: string) => {
      const { namespace, name } = parse(path);
      const podPath = `/api/v1/namespaces/${namespace ?? ""}/pods/${name ?? ""}-0`;
      const set = objects.get(path);
      const replicas = field(set, "spec", "replicas");
      const pod = objects.get(podPath);
      if (set !== undefined && replicas === 1 && pod === undefined) {
        const template = field(set, "spec", "template", "metadata");
        uids += 1;
        store(podPath, {
          apiVersion: "v1",
          kind: "Pod",
          metadata: {
            name: `${name ?? ""}-0`,
            namespace: namespace ?? "",
            uid: `uid-${uids}`,
            labels: record(field(template, "labels")),
            annotations: record(field(template, "annotations")),
            creationTimestamp: nowIso(),
          },
          spec: field(set, "spec", "template", "spec") ?? {},
          status: { phase: "Pending" },
        }, "ADDED");
      }
      if ((set === undefined || replicas === 0) && pod !== undefined && field(pod, "metadata", "deletionTimestamp") === undefined) deletePod(podPath, pod);
    };
    const deletePod = (podPath: string, pod: JsonObject) => {
      const metadata = isObject(pod["metadata"]) ? pod["metadata"] : {};
      store(podPath, { ...pod, metadata: { ...metadata, deletionTimestamp: "2026-12-07T00:00:00Z" } }, "MODIFIED");
      later(state.podGrace, () => {
        remove(podPath);
        // The StatefulSet makes its pod again if it still has a replica.
        const { namespace, name } = parse(podPath);
        const setPath = `/apis/apps/v1/namespaces/${namespace ?? ""}/statefulsets/${String.replace(/-0$/u, "")(name ?? "")}`;
        if (objects.has(setPath)) controller(setPath);
      });
    };

    const json = (value: Json, status = 200) => new Response(encodeJson(value), { status, headers: { "content-type": "application/json" } });
    const statusOf = (code: number, reason: string, message: string) => json({ kind: "Status", code, reason, message }, code);

    const handle = (request: Request, body: Json | undefined) => {
      const url = new URL(request.url);
      const { collection, name } = parse(url.pathname);
      log.push({ method: request.method, path: url.pathname, query: url.search, body });
      for (const [prefix, code] of failures) {
        if (!String.startsWith(prefix)(url.pathname) && !String.startsWith(prefix)(`${request.method} ${url.pathname}`)) continue;
        failures.delete(prefix);
        return statusOf(code, "Injected", `injected for ${prefix}`);
      }
      const path = name === undefined ? collection : `${collection}/${name}`;
      const current = objects.get(path);
      if (request.method === "GET" && name === undefined) {
        const selector = selectorOf(url.searchParams);
        if (url.searchParams.get("watch") === "true") {
          const timeout = Number.parseInt(url.searchParams.get("timeoutSeconds") ?? "60", 10);
          let watcher: Watcher | undefined;
          let open = true;
          const end = () => {
            if (watcher !== undefined) watchers.delete(watcher);
            open = false;
          };
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              const encoder = new TextEncoder();
              watcher = {
                collection,
                selector,
                send: (type, object) => {
                  if (open) controller.enqueue(encoder.encode(`${encodeJson({ type, object })}\n`));
                },
              };
              watchers.add(watcher);
              later(Math.min(timeout, 2) * 1000, () => {
                if (!open) return;
                end();
                controller.close();
              });
            },
            cancel: end,
          });
          return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        }
        const items = Array.filter(Array.fromIterable(objects.entries()), ([key, object]) => {
          const parsed = parse(key);
          const inCollection = collection === "/api/v1/namespaces" ? parsed.plural === "namespaces" && parsed.namespace === undefined : parsed.collection === collection;
          return inCollection && parsed.name !== undefined && matches(object, selector);
        });
        return json({ metadata: { resourceVersion: `${version}` }, items: Array.map(items, ([, object]) => object) });
      }
      if (request.method === "GET") return current === undefined ? statusOf(404, "NotFound", `${path} not found`) : json(current);
      if (request.method === "DELETE") {
        if (current === undefined) return statusOf(404, "NotFound", `${path} not found`);
        if (String.includes("/pods/")(path)) deletePod(path, current);
        else remove(path);
        return json(current);
      }
      if (!isObject(body)) return statusOf(400, "BadRequest", "no object");
      if (request.method === "POST") {
        const created = text(field(body, "metadata", "name")) ?? "";
        const target = `${collection}/${created}`;
        if (objects.has(target)) return statusOf(409, "AlreadyExists", `${target} exists`);
        uids += 1;
        const metadata = isObject(body["metadata"]) ? body["metadata"] : {};
        return json(store(target, { ...body, metadata: { ...metadata, uid: `uid-${uids}`, creationTimestamp: "2026-12-07T00:00:00Z" } }, "ADDED"), 201);
      }
      if (request.method === "PUT") {
        const expected = text(field(body, "metadata", "resourceVersion"));
        if (current === undefined) return statusOf(404, "NotFound", `${path} not found`);
        if (expected !== text(field(current, "metadata", "resourceVersion"))) return statusOf(409, "Conflict", `${path} changed`);
        return json(store(path, body, "MODIFIED"));
      }
      if (request.method === "PATCH") {
        const type = request.headers.get("content-type") ?? "";
        if (String.includes("merge-patch")(type)) {
          if (current === undefined) return statusOf(404, "NotFound", `${path} not found`);
          const merged = merge(current, body);
          return isObject(merged) ? json(store(path, merged, "MODIFIED")) : statusOf(400, "BadRequest", "no object");
        }
        // Server-side apply: what was applied, with the status and identity the server keeps; a resourceVersion in it
        // is a precondition.
        const expected = text(field(body, "metadata", "resourceVersion"));
        if (expected !== undefined && expected !== text(field(current, "metadata", "resourceVersion"))) return statusOf(409, "Conflict", `${path} changed`);
        const status = current === undefined ? undefined : current["status"];
        uids += current === undefined ? 1 : 0;
        const metadata = isObject(body["metadata"]) ? body["metadata"] : {};
        const kept = current === undefined
          ? { uid: `uid-${uids}`, creationTimestamp: "2026-12-07T00:00:00Z" }
          : { uid: field(current, "metadata", "uid") ?? "", creationTimestamp: field(current, "metadata", "creationTimestamp") ?? "" };
        const applied = { ...body, metadata: { ...metadata, ...kept }, ...(status === undefined ? {} : { status }) };
        return json(store(path, applied, current === undefined ? "ADDED" : "MODIFIED"), current === undefined ? 201 : 200);
      }
      return statusOf(405, "MethodNotAllowed", request.method);
    };

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const target = `${request.method} ${new URL(request.url).pathname}`;
        if (Array.some(Array.fromIterable(hang), (prefix) => String.startsWith(prefix)(target))) {
          const url = new URL(request.url);
          log.push({ method: request.method, path: url.pathname, query: url.search, body: undefined });
          return Effect.runPromise(Effect.never);
        }
        return request.text().then((raw) => handle(request, raw === "" ? undefined : Option.getOrUndefined(decodeJson(raw))));
      },
    });
    const fake: FakeKubernetes = {
      url: `http://127.0.0.1:${server.port}`,
      log,
      objects,
      failures,
      hang,
      at: (path) => objects.get(path),
      put: (path, object) => void store(path, object, objects.has(path) ? "MODIFIED" : "ADDED"),
      setStatus: (path, status) => {
        const pod = objects.get(path);
        if (pod !== undefined) store(path, { ...pod, status }, "MODIFIED");
      },
      drop: (path) => void remove(path),
      get podGrace() {
        return state.podGrace;
      },
      set podGrace(value) {
        state.podGrace = value;
      },
    };
    return { server, fake };
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
).pipe(Effect.map(({ fake }) => fake));
