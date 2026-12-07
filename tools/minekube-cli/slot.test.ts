import { describe, expect, test } from "bun:test";
import { mcpAtDevtools } from "./slot.ts";

describe(".mcp.json follows the dev slot", () => {
  test("the effect-ui server moves to the slot's devtools, other servers stay", () => {
    const text = `{\n  "mcpServers": {\n    "effect-ui": { "type": "http", "url": "http://127.0.0.1:4774/mcp" },\n    "other": { "type": "http", "url": "http://127.0.0.1:9999/mcp" }\n  }\n}\n`;
    const moved = mcpAtDevtools(5074)(text);
    expect(moved).toContain(`"effect-ui": { "type": "http", "url": "http://127.0.0.1:5074/mcp" }`);
    expect(moved).toContain("http://127.0.0.1:9999/mcp");
    expect(mcpAtDevtools(5074)(moved)).toBe(moved);
  });
});
