import { describe, expect, it } from "bun:test";
import { volumeNameOf } from "../src/Volume.ts";

describe("a volume's name", () => {
  it("is its id in kebab case, a DNS label", () => {
    expect(volumeNameOf("Data")).toBe("data");
    expect(volumeNameOf("WorldData")).toBe("world-data");
    expect(volumeNameOf("world_data 2")).toBe("world-data-2");
    expect(volumeNameOf("data")).toBe("data");
  });
});
