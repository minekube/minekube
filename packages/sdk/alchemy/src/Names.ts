import { Array, pipe, String } from "effect";

/** An id as a DNS label, which names a volume or an instance at the API: `WorldData` as `world-data`, anything else a DNS label cannot hold as a dash. */
export const dnsLabelOf = (id: string) =>
  pipe(
    String.split(id, /(?<=[a-z0-9])(?=[A-Z])|[^a-zA-Z0-9]+/u),
    Array.filter((word) => word !== ""),
    Array.map(String.toLowerCase),
    Array.join("-"),
  );
