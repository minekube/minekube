import { describe, expect, test } from "bun:test";
import { Array, Schema, String } from "effect";
import { PlatformVersion, runningVersion, runsVersion } from "../src/Registry.ts";

const valid = Schema.is(PlatformVersion);

describe("platform versions", () => {
  test("are PaperMC's, a Minecraft or Velocity version, or a Minestom release, with a suffix of letters and digits", () => {
    const good = ["26.3", "1.21.8", "4.3.1", "3.4.0-SNAPSHOT", "26.3-rc-3", "1.21-pre1", "1.0.0-alpha.2", "2026.12.05-26.2", "2026.12.05a-26.2"];
    expect(Array.filter(good, (version) => !valid(version))).toEqual([]);
    const bad = ["", "v26.3", "26.", "26..3", "26.3ab", "26.3A", "2026.12.05a.1", "26.3-", "26.3--rc", "26.3-rc.", "26.3-.rc", "26.3 build 1", "26.3/../x", String.repeat("1", 65)];
    expect(Array.filter(bad, valid)).toEqual([]);
    expect(valid(String.repeat("1", 64))).toBe(true);
  });

  test("compare by the first word of what a server runs", () => {
    expect(runningVersion("3.4.0-SNAPSHOT (git-8f8b3b2e-b500)")).toBe("3.4.0-SNAPSHOT");
    expect(runsVersion("26.3", "26.3")).toBe(true);
    expect(runsVersion("1.21.8", "26.3")).toBe(false);
  });
});
