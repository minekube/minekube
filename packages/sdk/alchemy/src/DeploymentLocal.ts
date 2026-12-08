/**
 * The deployment's watch in `alchemy dev`, as Alchemy's sidecar loads it: Vite's watch lives there, so a reload of the
 * stack keeps it. It calls the Minekube API MINEKUBE_API names (`mk dev` sets it to the one on this machine), else the one
 * this package was released for.
 */
import { Layer } from "effect";
import { layer } from "./Api.ts";
import { DeploymentDevLocal } from "./Deployment.ts";
import { buildServices } from "./Vite.ts";

export default DeploymentDevLocal.pipe(Layer.provide(Layer.mergeAll(layer(), buildServices)));
