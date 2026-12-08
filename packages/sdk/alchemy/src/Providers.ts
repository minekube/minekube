/**
 * Minekube's providers for a stack: `Alchemy.Stack("my-network", { providers: Minekube.providers(), state }, ...)`,
 * next to any other provider (`Cloudflare.providers()`). Every resource calls the Minekube API at `api`, by default
 * MINEKUBE_API, else the one `mk api` runs on this machine; the platforms ask PaperMC's download service.
 */
import { Layer } from "effect";
import { layer } from "./Api.ts";
import { bundleProviders } from "./Bundle.ts";
import { deploymentProviders } from "./Deployment.ts";
import { GrantProvider } from "./Host.ts";
import { InstanceProvider } from "./Instance.ts";
import { NetworkProvider } from "./Network.ts";
import * as Platform from "./Platform.ts";
import { RuleProvider } from "./Rule.ts";
import { RuntimeProvider } from "./Runtime.ts";
import { VolumeProvider } from "./Volume.ts";

export const providers = (options: { readonly api?: string } = {}) =>
  Layer.mergeAll(NetworkProvider, RuleProvider, InstanceProvider, GrantProvider, VolumeProvider, deploymentProviders).pipe(
    // The API stays in the stack's services too: a binding of a bundle records which API the stack calls.
    Layer.provideMerge(layer(options.api)),
    Layer.merge(Platform.providers),
    Layer.merge(RuntimeProvider),
    Layer.merge(bundleProviders),
  );
