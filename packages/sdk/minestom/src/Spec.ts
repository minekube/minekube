import { type Release, type Spec, type SpecOptions, specFor } from "@minekube/network/Instances";
import packageJson from "../package.json" with { type: "json" };

/** The Minekube release this package is: its version, and the Minestom version it pins. */
export const release: Release = { version: packageJson.version, platform: packageJson.minekube.platform };

/**
 * The spec of an instance that runs Minestom, as the Minekube API takes it. The platform is this package's, and its version is
 * the one this Minekube release pins (`version` runs another one a host serves). Free of `Java`, so a stack
 * (`alchemy.run.ts`) and a bundle import it alike: `Minekube.Instance("main", { network, spec: Minestom.spec({ memoryMiB: 1536 }) })`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a spec from options: no subject to pipe.
export const spec = (options: SpecOptions): Spec<"minestom"> => specFor("minestom", release, options);
