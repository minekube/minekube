import { Array, Effect, Record, Schema } from "effect";
import { parse, stringify, type TomlTable, type TomlValue } from "smol-toml";

class InvalidVelocityConfig extends Schema.TaggedError<InvalidVelocityConfig, { readonly brand: unique symbol }>()("InvalidVelocityConfig", {
  file: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.file} is no valid TOML (${this.reason}); fix it, or delete it and mk server --network writes a new one.`;
  }
}

/** What the dev network's Velocity needs, whatever else its `velocity.toml` says. */
export interface VelocitySettings {
  /** Where Velocity listens, on loopback: the relay in front of it is where players join. */
  readonly bind: string;
}

/** A first line that says who keeps the file, since rewriting it drops every comment. */
const header = "# Kept by `mk server --network`: it sets bind, advanced.login-ratelimit and advanced.accepts-transfers on every start, and writes the file anew without comments.\n";

const isTable = (value: TomlValue | undefined): value is TomlTable =>
  typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);

/**
 * `config` with what the dev network needs set: `bind`, no login limit per address (`advanced.login-ratelimit`,
 * 3 s by default), and players who come by Minecraft's transfer, as the hub sends them (`advanced.accepts-transfers`,
 * off by default). Every player of the dev network comes from this machine, and Velocity turns away a second player
 * who joins within that limit of the first without a line in any log.
 */
const settle = (config: TomlTable, settings: VelocitySettings): TomlTable => ({
  ...config,
  bind: settings.bind,
  advanced: { ...(isTable(config.advanced) ? config.advanced : {}), "login-ratelimit": 0, "accepts-transfers": true },
});

/**
 * A new `velocity.toml` for the dev network. `[servers]` names each Paper server, as Velocity needs one to start;
 * the connector registers each again at the port it picks the server by label at (`connector.json`).
 */
export const velocityConfig = ({ servers, secretFile, ...settings }: VelocitySettings & {
  readonly servers: ReadonlyArray<{ readonly name: string; readonly port: number }>;
  readonly secretFile: string;
}) =>
  header + stringify(settle({
    "config-version": "2.9",
    motd: "Minekube network dev proxy",
    "online-mode": false,
    "force-key-authentication": false,
    "player-info-forwarding-mode": "modern",
    "forwarding-secret-file": secretFile,
    servers: {
      ...Record.fromEntries(Array.map(servers, ({ name, port }) => [name, `127.0.0.1:${port}`] as const)),
      try: Array.map(Array.take(servers, 1), ({ name }) => name),
    },
    "forced-hosts": {},
  }, settings));

/**
 * `velocity.toml` as an earlier run (or a person) left it, with what the dev network needs set again: parsed and
 * written whole, so whatever its layout, the result is valid TOML with every other value kept.
 */
export const updateVelocityConfig = Effect.fn("updateVelocityConfig")(function* (file: string, text: string, settings: VelocitySettings) {
  const config = yield* Effect.try({
    try: () => parse(text),
    catch: (error) => InvalidVelocityConfig.make({ file, reason: error instanceof Error ? error.message : globalThis.String(error) }),
  });
  return header + stringify(settle(config, settings));
});
