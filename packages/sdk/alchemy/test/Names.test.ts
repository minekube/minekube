import { describe, expect, it } from "bun:test";
import { dnsLabelOf } from "../src/Names.ts";

describe("a DNS label made of an id", () => {
  it("is the id in kebab case", () => {
    expect(dnsLabelOf("Data")).toBe("data");
    expect(dnsLabelOf("WorldData")).toBe("world-data");
    expect(dnsLabelOf("world_data 2")).toBe("world-data-2");
    expect(dnsLabelOf("data")).toBe("data");
    expect(dnsLabelOf("lobby-1")).toBe("lobby-1");
  });
});
