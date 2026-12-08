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
 * const paper = yield* Minekube.Paper("Paper", { version: "26.3" });
 * const server = yield* Minekube.Server("Lobby", { network, name: "lobby", platform: paper, memoryMiB: 1024 });
 * yield* Minekube.Deployment("Lobby", { bundles: [yield* Game], network, on: [server] });
 * ```
 *
 * Importing it gives the stack an inert `Java` (PlanJava.ts), so a bundle's module keeps `Java.type` at its top level.
 */
import "./PlanJava.ts";
import { MinestomBundle, PaperBundle, VelocityBundle } from "./Bundle.ts";
import { Minestom as MinestomPlatform, Paper as PaperPlatform, Velocity as VelocityPlatform } from "./Platform.ts";

export { ApiFailed, MinekubeApi } from "./Api.ts";
export type { BundleAttributes, BundleProps } from "./Bundle.ts";
export { LoginServer, loginAudience, type LoginClient, type ServerEndpoint, TokenUnavailable } from "./Bindings.ts";
export { Deployment, type DeploymentProps, type BundleOf } from "./Deployment.ts";
export * as Host from "./Host.ts";
export { Instance, type InstanceAttributes, type InstanceProps } from "./Instance.ts";
export { LoginServerToken } from "./LoginServer.ts";
export { Network, type NetworkAttributes, type NetworkProps } from "./Network.ts";
export { type PlatformAttributes, type PlatformName, type PlatformProps } from "./Platform.ts";
export { compatible, Runtime, type RuntimeAttributes, type RuntimeProps } from "./Runtime.ts";
export { providers } from "./Providers.ts";
export { Rule, type RuleAttributes, type RuleProps } from "./Rule.ts";
export { ServerToken, ServerTokenInstance } from "./ServerToken.ts";
export { type HostedServerProps, type NetworkRef, type PlainServerProps, Server, type ServerOf } from "./Server.ts";
export { TrustServers, TrustServersJwks, Unauthorized, type ServerVerifier, verifier, type VerifiedServer } from "./TrustServers.ts";
export { Volume, type VolumeAttributes, type VolumeProps } from "./Volume.ts";
export { Rollout, type RolloutAttributes, type RolloutProps, Version, type VersionAttributes, type VersionProps } from "./Version.ts";

/** Paper: the platform as a resource (`Minekube.Paper("Paper", { version })`), and `Minekube.Paper.Bundle` for a game's module. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource with the bundle class beside it: a stack calls it with its id and props.
export const Paper = Object.assign(PaperPlatform, { Bundle: PaperBundle });
export type Paper = PaperPlatform;

/** Minestom: the platform as a resource, and `Minekube.Minestom.Bundle` for a game's module. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource with the bundle class beside it: a stack calls it with its id and props.
export const Minestom = Object.assign(MinestomPlatform, { Bundle: MinestomBundle });
export type Minestom = MinestomPlatform;

/** Velocity: the platform as a resource, and `Minekube.Velocity.Bundle` for a proxy bundle's module. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource with the bundle class beside it: a stack calls it with its id and props.
export const Velocity = Object.assign(VelocityPlatform, { Bundle: VelocityBundle });
export type Velocity = VelocityPlatform;
