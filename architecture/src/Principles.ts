/**
 * Every principle of `minekube`: the ones a graph can check as laws, the rest marked for review.
 */
import { Array, Option, Record } from "effect";
import { closure, layerOf } from "./Architecture.ts";
import type { Law, PrincipleLaws } from "./Laws.ts";
import type { minekube } from "./Minekube.ts";

const noFeatureCodeOnJvm: Law = {
  name: "noFeatureCodeOnJvm",
  says: "Only layer-1 mechanism runs on the JVM.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) =>
      node._tag === "Block" && Array.contains(node.runs, "jvm") && node.layer !== 1
        ? [{ law: "noFeatureCodeOnJvm", subject: id, detail: `runs on the JVM at layer ${node.layer}` }]
        : []
    ),
};

const primitivesNotPolicy: Law = {
  name: "primitivesNotPolicy",
  says: "A policy is a library or above (layer 2+), never a primitive or runtime.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) =>
      node._tag === "Block" && node.policy === true && node.layer < 2 ? [{ law: "primitivesNotPolicy", subject: id, detail: `a policy at layer ${node.layer}` }] : []
    ),
};

const localLikeRemote: Law = {
  name: "localLikeRemote",
  says: "A service that runs on Workers also runs locally, on Bun.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) =>
      node._tag === "Block" && node.layer === 3 && Array.contains(node.runs, "workers") && !Array.contains(node.runs, "bun")
        ? [{ law: "localLikeRemote", subject: id, detail: "runs on Workers only" }]
        : []
    ),
};

const oneCapabilityThreeSurfaces: Law = {
  name: "oneCapabilityThreeSurfaces",
  says: "An operator feature reaches a contract (a service or a host), the CLI and the config surface.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) => {
      if (node._tag !== "Feature" || node.operator !== true) return [];
      const needed = closure(architecture, id);
      const has = (want: string) => Array.some(needed, (entry) => entry.id === want);
      const contract = Array.some(needed, (entry) => entry.node._tag === "Block" && entry.node.contract === true);
      const missing = [...(has("cli") ? [] : ["the CLI"]), ...(has("alchemy") ? [] : ["the config surface"]), ...(contract ? [] : ["a contract"])];
      return missing.length === 0 ? [] : [{ law: "oneCapabilityThreeSurfaces", subject: id, detail: `lacks ${Array.join(missing, ", ")}` }];
    }),
};

const openSelfHostable: Law = {
  name: "openSelfHostable",
  says: "A core feature needs no service (layer 3) and no one's deployment (layer 4).",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) => {
      if (node._tag !== "Feature" || node.core !== true) return [];
      return Array.flatMap(closure(architecture, id), (needed) =>
        Option.match(layerOf(needed.node), {
          onNone: () => [],
          onSome: (layer) => (layer >= 3 ? [{ law: "openSelfHostable", subject: id, detail: `needs ${needed.id}, at layer ${layer}` }] : []),
        })
      );
    }),
};

const workersStayPossible: Law = {
  name: "workersStayPossible",
  says: "A service package (a block at services/<name>) runs on Workers and on Bun.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) =>
      node._tag === "Block" && Array.some(node.at ?? [], (path) => /^services\/[^/]+$/.test(path)) && !(Array.contains(node.runs, "workers") && Array.contains(node.runs, "bun"))
        ? [{ law: "workersStayPossible", subject: id, detail: `runs on ${Array.join(node.runs, ", ")}` }]
        : []
    ),
};

const networksAreDomains: Law = {
  name: "networksAreDomains",
  says: "No block, primitive, feature, possibility or option is named for a network, or for a name where a domain is meant.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) => {
      const named = node._tag === "Block" || node._tag === "Primitive" || node._tag === "Feature" || node._tag === "Possibility";
      const options = node._tag === "Decision" ? Array.map(Record.keys(node.options), (option) => ({ name: option, subject: `${id}.${option}` })) : [];
      const names = [...(named ? [{ name: id, subject: id }] : []), ...options];
      return Array.map(Array.filter(names, ({ name }) => /network|byName/iu.test(name)), ({ subject }) => ({ law: "networksAreDomains", subject, detail: "a domain, not a network or a name" }));
    }),
};

export const principleLaws: PrincipleLaws<typeof minekube.nodes> = {
  commonsNotGatekeeper: "review",
  primitivesNotPolicy,
  nativePlatformApi: "review",
  everythingIsEffectCode: "review",
  oneCapabilityThreeSurfaces,
  localLikeRemote,
  shortestFeedbackLoop: "review",
  sameBaseAsEveryone: "review",
  noFeatureCodeOnJvm,
  smallStableCore: "review",
  openSelfHostable,
  networksAreDomains,
  deleteSuperseded: "review",
  standardsFirst: "review",
  rustWhereFast: "review",
  workersStayPossible,
  fewerConcepts: "review",
  establishedNames: "review",
  updatesWithoutHands: "review",
};
