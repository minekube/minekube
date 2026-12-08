/**
 * Minekube as Alchemy resources. A game's module declares its bundle, as an Effect-native Worker declares itself, and
 * the stack places it:
 *
 * ```ts
 * // src/game.ts
 * export default class Game extends Minekube.Paper.Bundle<Game>()("game", { main: import.meta.url }, program) {}
 *
 * // alchemy.run.ts
 * const network = yield* Minekube.Network("Network", { name: "play" });
 * const lobby = yield* Minekube.Instance("lobby", { network, spec: Paper.spec({ memoryMiB: 1024 }) });
 * yield* Minekube.Deployment("Lobby", { bundles: [yield* Game], network, on: [lobby] });
 * ```
 *
 * Importing it gives the stack an inert `Java` (PlanJava.ts), so a bundle's module keeps `Java.type` at its top level.
 */
import "./PlanJava.ts";
import { MinestomBundle, PaperBundle, VelocityBundle } from "./Bundle.ts";

export { Access, type AccessAttributes, type AccessProps, player, serversOf } from "./Access.ts";
export { ApiFailed, MinekubeApi } from "./Api.ts";
export type { BundleAttributes, BundleProps } from "./Bundle.ts";
export { LoginServer, loginAudience, loginKeys, type LoginClient, type ServerEndpoint, TokenUnavailable } from "./Bindings.ts";
export { Deployment, type DeploymentProps, type BundleOf } from "./Deployment.ts";
export { Grant, type GrantAttributes, type GrantProps } from "./Grant.ts";
export { Host, host, type HostAttributes, type HostProps } from "./Host.ts";
export { Instance, type InstanceAttributes, type InstanceOf, type InstanceProps, InstanceRefused } from "./Instance.ts";
export { LoginServerToken } from "./LoginServer.ts";
export { Oidc, type OidcAttributes, type OidcProps } from "./Oidc.ts";
export { Network, type NetworkAttributes, type NetworkProps, type NetworkRef } from "./Network.ts";
export { type PlatformName } from "./Platform.ts";
export { providers } from "./Providers.ts";
export { InvalidRoute, Route, type RouteAttributes, RouteHeld, type RouteProps } from "./Route.ts";
export { ServerToken, ServerTokenInstance } from "./ServerToken.ts";
export { TrustServers, TrustServersJwks, Unauthorized, type ServerVerifier, verifier, type VerifiedServer } from "./TrustServers.ts";
export { compatible, Rollout, type RolloutAttributes, type RolloutProps, Version, type VersionAttributes, type VersionProps } from "./Version.ts";

/** `Minekube.Paper.Bundle` for a game's module on Paper; its spec is `Paper.spec` of `@minekube/paper`. */
export const Paper = { Bundle: PaperBundle };

/** `Minekube.Minestom.Bundle` for a game's module on Minestom; its spec is `Minestom.spec` of `@minekube/minestom`. */
export const Minestom = { Bundle: MinestomBundle };

/** `Minekube.Velocity.Bundle` for a proxy bundle's module. */
export const Velocity = { Bundle: VelocityBundle };
