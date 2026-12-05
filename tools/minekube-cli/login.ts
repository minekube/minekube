import { Console, Effect, Option } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { accountApi, client, readSessions, save } from "./account.ts";
import { refused, registryFlag } from "./registry.ts";

// Accounts (docs/network.md, "Konten"): `mk login` redeems a one-time code a Minekube login server gave the
// player for a session (`account.ts` keeps it).

/** Where players get a login code for `registry`: its hub, `play.<domain>` for `registry.<domain>`. */
const hubOf = (registry: string) => {
  const host = new URL(registry).hostname;
  return host.startsWith("registry.") ? `play.${host.slice("registry.".length)}` : undefined;
};

export const loginCommand = Command.make("login", {
  code: Flag.String("code").pipe(Flag.optional, Flag.withDescription("The login code the hub gave you. Without it, mk asks for it.")),
  device: Flag.String("device").pipe(Flag.withDefault("mk"), Flag.withDescription("A name for this session, e.g. the machine.")),
  registry: registryFlag,
}, ({ code, device, registry }) =>
  Effect.gen(function* () {
    const given = Option.isSome(code) ? code.value : yield* Effect.gen(function* () {
      const hub = hubOf(registry);
      yield* Console.log(
        hub === undefined
          ? "Join the registry's login server in Minecraft and click [Log in] in the chat for a code."
          : `Join ${hub} in Minecraft: Java Edition and click [Log in] in the chat for a code.`,
      );
      return yield* Prompt.String({ message: "Login code" });
    });
    const started = yield* refused((yield* client(registry)).session.start({ payload: { code: given, device } }));
    yield* save(registry, started);
    yield* Console.log(`Logged in as ${started.account.name} at ${registry}, until ${new Date(started.expiresAt).toISOString().slice(0, 10)} at the latest`);
  })
).pipe(Command.withDescription("Log in with your Minecraft account: join the Minekube hub, click [Log in] in the chat, and give mk the code it shows (or --code)."));

export const logoutCommand = Command.make("logout", { registry: registryFlag }, ({ registry }) =>
  Effect.gen(function* () {
    if ((yield* readSessions)[registry] === undefined) return yield* Console.log(`Not logged in at ${registry}`);
    // Ends the session at the registry; it is forgotten here even if the registry has ended it already.
    yield* Effect.flatMap(accountApi(registry), (api) => api.account.logout()).pipe(Effect.ignore);
    yield* save(registry, undefined);
    yield* Console.log(`Logged out at ${registry}`);
  })
).pipe(Command.withDescription("End this machine's session at the registry."));

export const whoamiCommand = Command.make("whoami", { registry: registryFlag }, ({ registry }) =>
  Effect.gen(function* () {
    const me = yield* refused(Effect.flatMap(accountApi(registry), (api) => api.account.me()));
    yield* Console.log(`${me.name} (${me.id}) at ${registry}`);
  })
).pipe(Command.withDescription("Show the Minecraft account mk is logged in as."));
