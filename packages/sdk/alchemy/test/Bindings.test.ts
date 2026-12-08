/* oxlint-disable effecttsgo/strict-effect-provide -- a test is an entry point. */
import { afterEach, describe, expect, it } from "bun:test";
import * as Output from "alchemy/Output";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { StackContext } from "alchemy/StackContext";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { MinekubeApi } from "../src/Api.ts";
import { LoginServer, loginAudience, loginKeys, workerUrlKey } from "../src/Bindings.ts";
import * as OnServer from "../src/OnServer.ts";
import * as Stack from "../src/index.ts";
import { LoginServerToken as PlannedLogin } from "../src/LoginServer.ts";
import { LoginServerToken as ServerLogin } from "../src/LoginServerOnServer.ts";
import { ServerToken as PlannedToken, ServerTokenInstance as PlannedTokenInstance } from "../src/ServerToken.ts";
import { ServerToken, ServerTokenInstance } from "../src/ServerTokenOnServer.ts";

/** A runtime's host whose connector signs `token` for any audience, recording the audiences it was asked for; or none. */
const hostSigning = (token: string | null) => {
  const asked: Array<string> = [];
  const host: NonNullable<typeof globalThis.__minekubeHost> = {
    getId: () => "test",
    getRevision: () => "1",
    getPreviousState: () => null,
    getGameTime: () => null,
    schedule: () => ({ close: () => undefined }),
    log: () => undefined,
    report: () => undefined,
    instanceToken: (audience: string) => {
      asked.push(audience);
      return token;
    },
    instanceSelf: () => null,
    instanceNetwork: () => null,
    apiRequest: () => null,
  };
  globalThis.__minekubeHost = host;
  return asked;
};

afterEach(() => {
  globalThis.__minekubeHost = undefined;
});

const env = (record: Record<string, string>) => ConfigProvider.layer(ConfigProvider.fromEnvRecord(record));

/** What a plan records into a bundle's environment: a runtime context that keeps what it is given, and a stack with a Worker in it. */
const planning = () => {
  const recorded = new Map<string, Output.Output>();
  const context = {
    Type: "Minekube.Paper.Bundle",
    id: "friends",
    env: {},
    get: () => Effect.undefined,
    set: (id: string, output: Output.Output) => {
      recorded.set(id, output);
      return Effect.succeed(id);
    },
  };
  const worker = {
    Namespace: undefined,
    FQN: "Worker",
    Type: "Cloudflare.Worker",
    LogicalId: "Worker",
    Props: {},
    RemovalPolicy: "destroy" as const,
    Adopt: undefined,
    Mode: undefined,
    RequiresImplementation: undefined,
    FormerFqns: undefined,
    Attributes: {},
    Binding: undefined,
    Providers: undefined,
    Lookup: undefined,
    url: Output.literal("http://localhost:1337"),
  };
  const stack = { name: "friends", stage: "dev", resources: { Worker: worker }, bindings: {}, actions: {} };
  const services = Layer.mergeAll(Layer.succeed(RuntimeContext, context), Layer.succeed(StackContext, stack));
  return { recorded, services };
};

describe("the bindings of a bundle", () => {
  it("are the same names on a server as in a stack", () => {
    for (const name of ["LoginServer", "LoginServerToken", "ServerToken", "ServerTokenInstance", "TokenUnavailable", "loginAudience"] as const) {
      expect(OnServer[name]).toBeDefined();
      expect(Stack[name]).toBeDefined();
    }
  });

  it("ServerToken records the Worker's URL at plan, and gives a placeholder nothing can call", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recorded, services } = planning();
      const endpoint = yield* PlannedToken.use((token) => token({ LogicalId: "Worker" })).pipe(Effect.provide(Layer.provideMerge(PlannedTokenInstance, services)));
      const url = recorded.get(workerUrlKey("Worker"));
      expect(url !== undefined && Output.isOutput(url)).toBe(true);
      expect(endpoint.url).toBe("http://plan.invalid");
      const failure = yield* Effect.flip(endpoint.token);
      expect(failure._tag).toBe("TokenUnavailable");
    })));

  it("ServerToken refuses at plan a Worker the stack has not declared", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { services } = planning();
      const exit = yield* Effect.exit(PlannedToken.use((token) => token({ LogicalId: "Other" })).pipe(Effect.provide(Layer.provideMerge(PlannedTokenInstance, services))));
      expect(exit._tag).toBe("Failure");
    })));

  it("ServerToken on a server is the recorded URL, with the connector's token for it as the audience", () =>
    Effect.runPromise(Effect.gen(function* () {
      const asked = hostSigning("header.claims.signature");
      const endpoint = yield* ServerToken({ LogicalId: "Worker" }).pipe(
        Effect.provide(Layer.merge(ServerTokenInstance, env({ [workerUrlKey("Worker")]: "http://localhost:1337" }))),
      );
      expect(endpoint.url).toBe("http://localhost:1337");
      const token = yield* endpoint.token;
      expect(token).toBe("header.claims.signature");
      expect(asked).toEqual(["http://localhost:1337"]);
    })));

  it("ServerToken on a server has no token for a server outside any network, or one the connector refuses", () =>
    Effect.runPromise(Effect.gen(function* () {
      hostSigning(null);
      const endpoint = yield* ServerToken({ LogicalId: "Worker" }).pipe(
        Effect.provide(Layer.merge(ServerTokenInstance, env({ [workerUrlKey("Worker")]: "http://localhost:1337" }))),
      );
      const failure = yield* Effect.flip(endpoint.token);
      expect(failure._tag).toBe("TokenUnavailable");
      expect(failure.message).toContain("belongs to no network");
    })));

  it("LoginServer records the API and the command to log in at plan", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recorded, services } = planning();
      const api = Layer.succeed(MinekubeApi, MinekubeApi.of({ url: "http://localhost:8976", call: () => Effect.die("no call at plan") }));
      const login = yield* Effect.serviceOption(LoginServer).pipe(Effect.provide(Layer.provideMerge(PlannedLogin, Layer.merge(services, api))));
      expect(Option.isSome(login)).toBe(true);
      expect(recorded.has(loginKeys.api)).toBe(true);
      expect(recorded.has(loginKeys.command)).toBe(true);
    })));

  it("LoginServer on a server calls the API signed in as the server, with a token for its own audience", () =>
    Effect.runPromise(Effect.gen(function* () {
      const asked = hostSigning("header.claims.signature");
      const seen: Array<string | null> = [];
      const server = Bun.serve({ port: 0, fetch: (request) => {
        seen.push(request.headers.get("authorization"));
        return Response.json({ player: "x" }, { status: 401 });
      } });
      const login = yield* LoginServer.use((service) => Effect.map(service.api, (api) => ({ api, command: service.command("ABCD-1234") }))).pipe(
        Effect.provide(Layer.provide(ServerLogin, env({ [loginKeys.api]: `http://localhost:${server.port}`, [loginKeys.command]: "mk login --api http://localhost:8976 --code" }))),
      );
      expect(login.command).toBe("mk login --api http://localhost:8976 --code ABCD-1234");
      const outcome = yield* Effect.exit(login.api.login.player({ params: { player: "069a79f4-44e9-4726-a5be-fca90e38aaf5" } }));
      expect(outcome._tag).toBe("Failure");
      yield* Effect.promise(() => server.stop(true));
      expect(seen).toEqual(["Bearer header.claims.signature"]);
      expect(asked).toEqual([loginAudience]);
    })));
});
