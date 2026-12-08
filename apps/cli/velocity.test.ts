import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { updateVelocityConfig, velocityConfig } from "./velocity.ts";

const settings = { bind: "127.0.0.1:25578" };

/** What the dev network needs Velocity to read from a `velocity.toml`, as TOML says. */
const needed = { bind: "127.0.0.1:25578", advanced: { "login-ratelimit": 0, "accepts-transfers": true } };

const updated = (text: string) => Effect.runSync(updateVelocityConfig("velocity.toml", text, settings));

describe("velocity.toml", () => {
  it("is new with the dev network's settings", () => {
    const text = velocityConfig({ ...settings, servers: [{ name: "lobby", port: 25580 }, { name: "arena", port: 25581 }], secretFile: "forwarding.secret" });
    expect(Bun.TOML.parse(text)).toMatchObject({
      ...needed,
      "player-info-forwarding-mode": "modern",
      servers: { lobby: "127.0.0.1:25580", arena: "127.0.0.1:25581", try: ["lobby"] },
    });
    // Written again, it stays the same.
    expect(updated(text)).toBe(text);
  });

  const cases: ReadonlyArray<readonly [string, string]> = [
    ["an indented key", `  bind = "0.0.0.0:25577"\n\n[advanced]\n  login-ratelimit = 3000\n`],
    ["keys without spaces", `bind="0.0.0.0:25577"\n[advanced]\nlogin-ratelimit=3000\n`],
    ["a comment after a table header", `bind = "0.0.0.0:25577"\n[advanced] # tuning\nlogin-ratelimit = 3000\n`],
    ["[advanced] as the last line, without a newline", `bind = "0.0.0.0:25577"\n[advanced]`],
    ["no bind, and [advanced] last", `motd = "hi"\n\n[advanced]\ncompression-threshold = 256\n`],
    ["no [advanced]", `bind = "0.0.0.0:25577"\n\n[servers]\nlobby = "127.0.0.1:25580"\ntry = ["lobby"]\n`],
    ["a bind inside another table", `[query]\nbind = "nope"\n`],
  ];
  for (const [name, text] of cases) {
    it(`is valid TOML with the dev network's settings after an update of one with ${name}`, () => {
      expect(Bun.TOML.parse(updated(text))).toMatchObject(needed);
    });
  }

  it("keeps every other value", () => {
    const text = `config-version = "2.9"\nmotd = "hi"\n\n[servers]\nlobby = "127.0.0.1:25580"\ntry = ["lobby"]\n\n[advanced]\ncompression-threshold = 256\n\n[query]\nbind = "nope"\n`;
    expect(Bun.TOML.parse(updated(text))).toEqual({
      "config-version": "2.9",
      motd: "hi",
      bind: "127.0.0.1:25578",
      servers: { lobby: "127.0.0.1:25580", try: ["lobby"] },
      advanced: { "compression-threshold": 256, "login-ratelimit": 0, "accepts-transfers": true },
      query: { bind: "nope" },
    });
  });

  it("is refused with its name when it is no TOML", () => {
    const refused = Effect.runSync(Effect.flip(updateVelocityConfig("velocity.toml", "bind = \n[advanced", settings)));
    expect(refused.message).toContain("velocity.toml is no valid TOML");
  });
});
