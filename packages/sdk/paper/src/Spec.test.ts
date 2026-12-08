import { describe, expect, test } from "bun:test";
import { Spec } from "@minekube/network/Instances";
import { Schema } from "effect";
import { Paper } from "./index.ts";

describe("Paper.spec", () => {
  test("is the API's spec for Paper at the version this release pins, from memory alone", () => {
    const spec = Paper.spec({ memoryMiB: 1536 });
    expect(spec).toEqual({ platform: "paper", version: Paper.release.platform.version, resources: { memoryMiB: 1536 } });
    expect(Schema.is(Spec)(spec)).toBe(true);
  });

  test("takes volumes, properties and a class as they are, and another version a host serves", () => {
    const spec = Paper.spec({ memoryMiB: 2048, class: "standard", version: "1.21.8", volumes: { "/data": { name: "world", sizeMiB: 5120 } }, properties: { "paper.disable-watchdog": "true" } });
    expect(spec.version).toBe("1.21.8");
    expect(spec).toMatchObject({ class: "standard", volumes: { "/data": { name: "world", sizeMiB: 5120 } }, properties: { "paper.disable-watchdog": "true" } });
    expect(Schema.is(Spec)(spec)).toBe(true);
  });

  test("is typed for Paper: its spec is no spec of minestom", () => {
    const takes = (spec: Spec<"minestom">) => spec.platform;
    // @ts-expect-error The platform comes from the package, and it is Paper.
    const platform: string = takes(Paper.spec({ memoryMiB: 1024 }));
    expect(platform).toBe("paper");
  });
});
