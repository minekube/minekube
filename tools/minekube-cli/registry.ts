import { Claimed, Instances } from "@minekube/network/Registry";
import { Config, Console, Data, Effect, Redacted } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** The registry `bun run registry` in `infra` runs, with the tokens it gets in development. */
export const defaultRegistry = "http://localhost:4776";

class RegistryRefused extends Data.TaggedError("RegistryRefused")<{ readonly status: number; readonly reason: string }> {
  override get message() {
    return `The registry refused (${this.status}): ${this.reason}`;
  }
}

const registryFlag = Flag.String("registry").pipe(
  Flag.withFallbackConfig(Config.String("MINEKUBE_REGISTRY")),
  Flag.withDefault(defaultRegistry),
  Flag.withDescription("The registry's URL; or MINEKUBE_REGISTRY."),
);

const networkFlag = Flag.String("network").pipe(Flag.withDescription("The network's name, as in <network>.minekube.net."));

/** Sends `request` with the dev token; the body as `decode` reads it, or why the registry refused. */
const send = <A>(request: HttpClientRequest.HttpClientRequest, decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const token = yield* Config.Redacted("MINEKUBE_DEV_TOKEN");
    const response = yield* (yield* HttpClient.HttpClient).execute(HttpClientRequest.bearerToken(request, Redacted.value(token)));
    if (response.status >= 300) return yield* new RegistryRefused({ status: response.status, reason: yield* response.text });
    return yield* decode(response);
  });

export const claimCommand = Command.make("claim", {
  code: Argument.String("code").pipe(Argument.withDescription("The code the instance logs while it belongs to no network.")),
  network: networkFlag,
  registry: registryFlag,
}, ({ code, network, registry }) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.post(`${registry}/v1/claims`).pipe(HttpClientRequest.bodyJsonUnsafe({ code: code.toUpperCase(), network }));
    const claimed = yield* send(request, HttpClientResponse.schemaBodyJson(Claimed));
    yield* Console.log(`${claimed.id} is in ${claimed.network} now`);
  })
).pipe(Command.withDescription("Add a new instance to a network with the code it logs. Needs MINEKUBE_DEV_TOKEN."));

export const instancesCommand = Command.make("instances", {
  network: networkFlag,
  selector: Flag.String("selector").pipe(
    Flag.withAlias("l"),
    Flag.optional,
    Flag.withDescription("A label selector, as kubectl's -l: stage=lobby,region in (eu,us)."),
  ),
  registry: registryFlag,
}, ({ network, selector, registry }) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get(`${registry}/v1/instances`).pipe(
      HttpClientRequest.setUrlParams({ network, ...(selector._tag === "Some" ? { selector: selector.value } : {}) }),
    );
    const instances = yield* send(request, HttpClientResponse.schemaBodyJson(Instances));
    if (instances.length === 0) return yield* Console.log(`No instances in ${network}${selector._tag === "Some" ? ` match ${selector.value}` : ""}`);
    for (const instance of instances) {
      const load = `${instance.load.players}/${instance.load.maxPlayers === 0 ? "-" : instance.load.maxPlayers}`;
      const labels = Object.entries(instance.labels).map(([key, value]) => `${key}=${value}`).sort().join(",");
      yield* Console.log(`${instance.id.slice(0, 12)}  ${instance.online ? "online " : "offline"}  ${load.padEnd(7)}  ${labels}`);
    }
  })
).pipe(Command.withDescription("List a network's instances, with their labels, players and whether they are online. Needs MINEKUBE_DEV_TOKEN."));
