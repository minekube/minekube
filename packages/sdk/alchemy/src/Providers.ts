/**
 * Minekube's providers for a stack: `Alchemy.Stack("my-network", { providers: Minekube.providers(), state }, ...)`,
 * next to any other provider (`Cloudflare.providers()`). Every resource calls the Minekube API at `api`, by default
 * MINEKUBE_API, else the one `mk api` runs on this machine, with `token`, by default the one `mk` shows
 * (MINEKUBE_API_TOKEN, else its own for a local API, else the session of `mk login`): an Effect run for each call, so it
 * may mint a short-lived token each time, as a deployment's does from its cluster.
 */
import { Layer } from "effect";
import { layer, type TokenSource } from "./Api.ts";
import { bundleProviders } from "./Bundle.ts";
import { AccessProvider } from "./Access.ts";
import { deploymentProviders } from "./Deployment.ts";
import { GrantProvider } from "./Grant.ts";
import { HostProvider } from "./Host.ts";
import { InstanceProvider } from "./Instance.ts";
import { NetworkProvider } from "./Network.ts";
import { OidcProvider } from "./Oidc.ts";
import { RouteProvider } from "./Route.ts";

export const providers = (options: { readonly api?: string; readonly token?: TokenSource } = {}) =>
  Layer.mergeAll(NetworkProvider, RouteProvider, AccessProvider, OidcProvider, InstanceProvider, GrantProvider, HostProvider, deploymentProviders).pipe(
    // The API stays in the stack's services too: a binding of a bundle records which API the stack calls.
    Layer.provideMerge(layer(options)),
    Layer.merge(bundleProviders),
  );
