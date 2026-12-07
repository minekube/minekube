/**
 * What `develop` (`vite dev`, `mk dev`) reports as it builds and installs: typed, so `mk dev` renders it as lines for a
 * pipe or an agent, or as its dashboard for a person, from the same values. `vite dev` prints each as its line.
 */
import { Array, Schema } from "effect";
import { Platform } from "./Config.ts";

/** It builds these bundles again on every save of a file they import. */
export const Watching = Schema.TaggedStruct("Watching", { bundles: Schema.Array(Schema.String) });

/** A build that worked, installed on the dev servers in `files` (none when nothing on this machine runs its platform). */
export const Installed = Schema.TaggedStruct("Installed", {
  name: Schema.String,
  platform: Platform,
  bytes: Schema.Int,
  /** How long the build took, in milliseconds. */
  duration: Schema.Finite,
  files: Schema.Array(Schema.String),
  /** The SHA-256 of the bundle, hex: the digest a runtime reports for it, its first 8 characters its revision. */
  sha256: Schema.String,
});

/** A build that failed: Vite said why already, and the servers keep the last build that worked. */
export const BuildFailed = Schema.TaggedStruct("BuildFailed", { name: Schema.String });

/** A build that worked and could not be installed. */
export const InstallFailed = Schema.TaggedStruct("InstallFailed", { name: Schema.String, reason: Schema.String });

export const DevReport = Schema.Union([Watching, Installed, BuildFailed, InstallFailed]).annotate({ identifier: "DevReport" });
export type DevReport = typeof DevReport.Type;

/** Whether the report tells of something that went wrong. */
export const failed = (report: DevReport) => report._tag === "BuildFailed" || report._tag === "InstallFailed";

/** The report as one line, as `vite dev` and `mk dev` print it. */
export const describe = (report: DevReport): string => {
  switch (report._tag) {
    case "Watching":
      return `Building ${Array.join(report.bundles, ", ")} again on every save of a file they import.`;
    case "Installed": {
      const size = `${(report.bytes / 1024).toFixed(0)} KB`;
      return report.files.length === 0
        ? `${report.name} (${report.platform}): built ${size} in ${report.duration} ms; the daemon has no client to install it into`
        : `${report.name} (${report.platform}): installed ${size} in ${report.duration} ms (${Array.join(report.files, ", ")})`;
    }
    case "BuildFailed":
      return `${report.name}: build failed; the servers keep the last build, until a save builds again`;
    case "InstallFailed":
      return `${report.name}: install failed: ${report.reason}`;
  }
};
