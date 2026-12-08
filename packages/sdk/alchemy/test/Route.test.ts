/**
 * `Minekube.Route` as a stack runs it, against a local Minekube API of the test's own: a route is claimed and never
 * taken over, moved and released only as the resource wrote it, adopted only on purpose.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { managerClient, throwawayApi } from "@minekube/cli/minekube-api";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import type { Diff } from "alchemy/Diff";
import { noopSession } from "alchemy/Report";
import { ConfigProvider, Effect, FileSystem, Layer, Path, Random, Scope } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { layer as apiLayer } from "../src/Api.ts";
import * as Minekube from "../src/index.ts";
import { InvalidRoute, Route, RouteHeld, type RouteAttributes, type RouteProps, RouteProvider } from "../src/Route.ts";

const services = Layer.mergeAll(FetchHttpClient.layer, Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)), BunServices.layer);

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof services>>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(services)));

/** The route provider a stack runs, calling a local API of the test's own, and that API's admin client. */
const stack = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
  const api = yield* asMk(throwawayApi(path.join(home, "api.log")));
  const admin = yield* asMk(managerClient(api));
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the provider is built once for the test.
  const provider = yield* asMk(Provider.findProvider(Route).pipe(Effect.provide(RouteProvider.pipe(Layer.provide(apiLayer({ api }))))));
  const input = { id: "Route", fqn: "Route", instanceId: "test", bindings: [], session: noopSession };
  const reconcile = (news: RouteProps, output?: RouteAttributes) =>
    asMk(provider.reconcile({ ...input, news, olds: undefined, output }));
  const read = (olds: RouteProps, output?: RouteAttributes): Effect.Effect<RouteAttributes | undefined, Provider.ProviderError> =>
    asMk(provider.read?.({ ...input, olds, output }) ?? Effect.undefined);
  const remove = (olds: RouteProps, output: RouteAttributes) => asMk(provider.delete({ ...input, olds, output }));
  const diff = (news: RouteProps, olds: RouteProps): Effect.Effect<Diff | void, Provider.ProviderError> =>
    asMk(provider.diff?.({ ...input, news, olds, oldBindings: [], newBindings: [], output: undefined }) ?? Effect.undefined);
  const run = (yield* Random.nextIntBetween(0, 2 ** 40)).toString(36);
  return { admin, reconcile, read, remove, diff, network: `route-${run}` };
});

describe("a route", () => {
  test("is claimed, moved and released as the resource wrote it, and never taken over", () =>
    run(Effect.gen(function* () {
      const { admin, reconcile, read, remove, network } = yield* stack;
      const props = (to: RouteProps["to"], hostname = "arena"): RouteProps => ({ network, hostname, to });
      const listed = admin.routes.list({ params: { network } });

      // Created, with the selector as the API keeps it.
      const none = yield* read(props("game=arena"));
      expect(none).toBeUndefined();
      const made = yield* reconcile(props("mode in (solo,duo), game=arena"));
      expect([made.network, made.hostname, made.selector]).toEqual([network, "arena", "game=arena,mode in (duo,solo)"]);

      // Held: another resource of the same hostname is refused, and its read says it is not ours.
      const second = yield* Effect.flip(reconcile(props("game=duels")));
      expect(second).toBeInstanceOf(RouteHeld);
      const foreign = yield* read(props("game=duels"));
      expect(foreign === undefined ? false : Unowned.is(foreign)).toBe(true);
      const own = yield* read(props("game=arena"), made);
      expect(own === undefined ? true : Unowned.is(own)).toBe(false);

      // Moved at its own revision, to an instance by its name.
      const moved = yield* reconcile(props({ network, name: "round-1" }), made);
      expect([moved.selector, moved.revision > made.revision]).toEqual(["minekube.com/instance=round-1", true]);

      // Changed by someone else since: the resource's next write is refused and theirs stands.
      yield* admin.routes.put({ params: { network, hostname: "arena" }, payload: { selector: { matchLabels: { game: "theirs" } }, replace: "any" } });
      const stale = yield* Effect.flip(reconcile(props("game=arena"), moved));
      expect(stale).toBeInstanceOf(RouteHeld);
      const theirs = yield* listed;
      expect(theirs[0]?.selector).toEqual({ matchLabels: { game: "theirs" } });
      // Deleting the resource leaves a route that is theirs now.
      yield* remove(props("game=arena"), moved);
      const stays = yield* listed;
      expect(stays[0]?.selector).toEqual({ matchLabels: { game: "theirs" } });

      // Adopted: the engine hands over what read found, and the resource moves it from there.
      const found = yield* read(props("game=arena"));
      const adopted = yield* reconcile(props("game=arena"), found === undefined ? undefined : { ...found });
      expect(adopted.selector).toBe("game=arena");

      // Released at its own revision, and again where it is gone already.
      yield* remove(props("game=arena"), adopted);
      const released = yield* listed;
      expect(released).toEqual([]);
      yield* remove(props("game=arena"), adopted);

      // Removed by someone else: the next deploy claims it again.
      const again = yield* reconcile(props("game=arena"));
      yield* admin.routes.remove({ params: { network, hostname: "arena" }, query: {} });
      const reclaimed = yield* reconcile(props("game=arena"), again);
      const claimed = yield* listed;
      expect(claimed[0]?.revision).toBe(reclaimed.revision);
    })), 120_000);

  test("takes a selector or an instance of its own network, and the bare address", () =>
    run(Effect.gen(function* () {
      const { reconcile, diff, network } = yield* stack;
      const bad = yield* Effect.flip(reconcile({ network, hostname: "@", to: "game in (" }));
      expect(bad).toBeInstanceOf(InvalidRoute);
      const elsewhere = yield* Effect.flip(reconcile({ network, hostname: "@", to: { network: "other", name: "lobby" } }));
      expect(elsewhere).toBeInstanceOf(InvalidRoute);
      const entry = yield* reconcile({ network, hostname: "@", to: { network, name: "lobby" } });
      expect([entry.hostname, entry.selector]).toEqual(["@", "minekube.com/instance=lobby"]);

      // The same servers by another name are no change; another hostname is another route; another target an update.
      const same = yield* diff({ network, hostname: "@", to: "minekube.com/instance=lobby" }, { network, hostname: "@", to: { network, name: "lobby" } });
      expect(same).toEqual({ action: "noop" });
      const moved = yield* diff({ network, hostname: "arena", to: "game=arena" }, { network, hostname: "@", to: "game=arena" });
      expect(moved).toEqual({ action: "replace" });
      const changed = yield* diff({ network, hostname: "@", to: "game=duels" }, { network, hostname: "@", to: "game=arena" });
      expect(changed).toBeUndefined();
    })), 120_000);
});

describe("a route's target", () => {
  test("is a selector or an instance resource, nothing else", () => {
    const declare = Effect.gen(function* () {
      const lobby = yield* Minekube.Instance("lobby", { network: "play", spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } } });
      yield* Minekube.Route("Entry", { network: "play", hostname: "@", to: lobby });
      yield* Minekube.Route("Arena", { network: "play", hostname: "arena", to: "game=arena" });
      // @ts-expect-error A route leads to a selector or an instance, not a number.
      yield* Minekube.Route("Bad", { network: "play", hostname: "@", to: 3 });
    });
    // Declared only, never run: what this test checks is what compiles.
    expect(Effect.isEffect(declare)).toBe(true);
  });
});
