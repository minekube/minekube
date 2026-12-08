/**
 * A Minekube API of the tests' own (Bun.serve), as much of one as a host uses: the networks that grant it
 * (`GET /v1/hosts/self/networks`, a long-poll), a socket per granted network that answers the host's `Capabilities`
 * with a `Snapshot`, observations and enrollments.
 */
import { type Assigned, type Grant, type Observed, ToHost } from "@minekube/network/Instances";
import { Array, Effect, Option, Schema, String } from "effect";

const encodeToHost = Schema.encodeOption(Schema.fromJsonString(ToHost));
/** Long after any test: an enrollment token that never runs out within one. */
const farFuture = 4_102_444_800_000;

interface SocketData {
  readonly network: string;
}

/** What the fake API holds and saw. */
export interface FakeMinekube {
  readonly url: string;
  /** The networks with a socket open now. */
  readonly open: Set<string>;
  /** What the host observed, by network, in order. */
  readonly observed: Array<{ readonly network: string; readonly observed: Observed }>;
  /** Grants `network` to the host, or changes its grant, with the instances its socket assigns the host. */
  readonly grant: (network: string, grant: Grant, instances: ReadonlyArray<Assigned>) => void;
}

export const fakeMinekube = Effect.acquireRelease(
  Effect.sync(() => {
    const grants = new Map<string, Grant>();
    const assigned = new Map<string, ReadonlyArray<Assigned>>();
    const open = new Set<string>();
    const observed: Array<{ readonly network: string; readonly observed: Observed }> = [];
    let version = 1;
    let waiters: Array<() => void> = [];
    const answer = () => Response.json({ resourceVersion: version, networks: Array.map([...grants], ([network, grant]) => ({ network, grant })) });
    const server = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, server) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/hosts/self/networks") {
          const after = url.searchParams.get("resourceVersion");
          if (after === null || Number(after) !== version) return answer();
          const wait = Number(url.searchParams.get("wait") ?? "25") * 1000;
          // Answered on the next change, or once the wait is over.
          return Effect.runPromise(Effect.callback<void>((resume) => void waiters.push(() => resume(Effect.void))).pipe(Effect.timeoutOption(wait), Effect.map(answer)));
        }
        const network = String.split(url.pathname, "/")[3] ?? "";
        if (String.endsWith("/host")(url.pathname)) {
          if (!grants.has(network)) return new Response("grants this host nothing", { status: 403 });
          return server.upgrade(request, { data: { network } }) ? undefined : new Response("no upgrade", { status: 400 });
        }
        if (String.endsWith("/observations")(url.pathname)) {
          return request.json().then((items: ReadonlyArray<Observed>) => {
            for (const item of items) observed.push({ network, observed: item });
            return new Response(null, { status: 204 });
          });
        }
        if (String.endsWith("/enrollments")(url.pathname)) return Response.json({ token: "mke_fake", expiresAt: farFuture });
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open: (socket) => void open.add(socket.data.network),
        message: (socket, message) => {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          if (text === "ping") return void socket.send("pong");
          // The host's Capabilities: every instance it runs there.
          const network = socket.data.network;
          const snapshot = encodeToHost({ _tag: "Snapshot", network, resourceVersion: 1, instances: assigned.get(network) ?? [] });
          if (Option.isSome(snapshot)) socket.send(snapshot.value);
        },
        close: (socket) => void open.delete(socket.data.network),
      },
    });
    const fake: FakeMinekube = {
      url: `http://127.0.0.1:${server.port}`,
      open,
      observed,
      grant: (network, grant, instances) => {
        grants.set(network, grant);
        assigned.set(network, instances);
        version += 1;
        const woken = waiters;
        waiters = [];
        for (const wake of woken) wake();
      },
    };
    return { server, fake };
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
).pipe(Effect.map(({ fake }) => fake));
