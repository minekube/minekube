/**
 * A volume of a network: world data and keys that outlive a server, mounted at `/data` by the server that names it
 * (`Server`'s `volume`). The Minekube API keeps a volume with its network from the moment a server's spec names it, and a
 * new spec (another generation, even another server) mounts the same one by its name; it has no way to delete one yet,
 * so a volume stays when the resource goes, and `Alchemy.RemovalPolicy.retain()` says so in the stack where the data matters.
 */
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Effect, pipe, String } from "effect";
import { type NetworkRef, networkName } from "./Server.ts";

export interface VolumeProps {
  /** The network the volume is in, the one of the server that mounts it: its resource, or its name. */
  readonly network: NetworkRef;
  /** Its size in MiB, 256 to 1048576: what counts against the network's grant for volumes. */
  readonly sizeMiB: number;
  /** Its name at the API, a DNS label: the resource's id in kebab case (`WorldData` is `world-data`) without one. */
  readonly name?: string;
}

export interface VolumeAttributes {
  readonly network: string;
  readonly name: string;
  readonly sizeMiB: number;
}

export interface Volume extends Resource<"Minekube.Volume", ResourceProps, VolumeAttributes> {}
const VolumeResource = Resource<Volume>("Minekube.Volume");

/** The volume as the resource holds it: the network by its name. */
interface ResourceProps extends Omit<VolumeProps, "network"> {
  readonly network: string;
}

/** Declares the volume: a name and a size in a network, which servers of it mount. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declares a resource: a stack calls it with its id and props.
export const Volume = (id: string, props: VolumeProps) => VolumeResource(id, { ...props, network: networkName(props.network) });

/** An id as a volume's name: `WorldData` as `world-data`, anything else a DNS label cannot hold as a dash. */
export const volumeNameOf = (id: string) =>
  pipe(
    String.split(id, /(?<=[a-z0-9])(?=[A-Z])|[^a-zA-Z0-9]+/u),
    Array.filter((word) => word !== ""),
    Array.map(String.toLowerCase),
    Array.join("-"),
  );

export const VolumeProvider = Provider.effect(VolumeResource, Effect.succeed({
  stables: ["network", "name"],
  // Another name or network is another volume, with none of this one's data: a size is a change of this one.
  diff: ({ news, olds }) => Effect.sync(() => {
    if (!isResolved(news)) return undefined;
    return news.network !== olds.network || news.name !== olds.name ? { action: "replace" as const } : undefined;
  }),
  reconcile: ({ id, news }) => Effect.succeed({ network: news.network, name: news.name ?? volumeNameOf(id), sizeMiB: news.sizeMiB }),
  // The volume is the API's, kept with its network: nothing to delete.
  delete: ({ output, session }) => session.note(`${output.name} stays with ${output.network}: the Minekube API has no way to delete a volume yet`),
}));
