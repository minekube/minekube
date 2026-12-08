import { describe, expect, test } from "bun:test";
import { Spec } from "@minekube/network/Instances";
import { Schema } from "effect";
import { Minestom } from "./index.ts";

describe("Minestom.spec", () => {
  test("is the API's spec for Minestom at the version this release pins, from memory alone", () => {
    const spec = Minestom.spec({ memoryMiB: 1536 });
    expect(spec).toEqual({ platform: "minestom", version: Minestom.release.platform.version, resources: { memoryMiB: 1536 } });
    expect(Schema.is(Spec)(spec)).toBe(true);
  });

  test("takes volumes, properties and a class as they are, and another version a host serves", () => {
    const spec = Minestom.spec({ memoryMiB: 2048, class: "standard", version: "2026.10.07-26.2", volumes: { "/data": { name: "world", sizeMiB: 5120 } }, properties: { "minestom.entity-view-distance": "8" } });
    expect(spec.version).toBe("2026.10.07-26.2");
    expect(spec).toMatchObject({ class: "standard", volumes: { "/data": { name: "world", sizeMiB: 5120 } }, properties: { "minestom.entity-view-distance": "8" } });
    expect(Schema.is(Spec)(spec)).toBe(true);
  });

  test("is typed for Minestom: its spec is no spec of paper", () => {
    const takes = (spec: Spec<"paper">) => spec.platform;
    // @ts-expect-error The platform comes from the package, and it is Minestom.
    const platform: string = takes(Minestom.spec({ memoryMiB: 1024 }));
    expect(platform).toBe("minestom");
  });
});
