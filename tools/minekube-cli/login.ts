import { Console, DateTime, Effect, Option } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { accountApi, client, readSessions, save } from "./account.ts";
import { refused, apiFlag } from "./minekube-api.ts";

// Accounts (docs/network.md, "Konten"): `mk login` redeems a one-time code a Minekube login server gave the
// player for a session (`account.ts` keeps it).

/** Asks for the login code the hub of `api` hands out; the API says where its hub is. */
const askForCode = Effect.fn("askForCode")(function* (api: string) {
  const minekube = yield* client(api);
  const hub = yield* minekube.session.hub().pipe(Effect.map((answer) => answer.address), Effect.orElseSucceed(() => undefined));
  yield* Console.log(
    hub === undefined
      ? "Join the Minekube API's login server in Minecraft and click [Log in] in the chat for a code."
      : `Join ${hub} in Minecraft: Java Edition and click [Log in] in the chat for a code.`,
  );
  return yield* Prompt.String({ message: "Login code" });
});

export const loginCommand = Command.make("login", {
  code: Flag.String("code").pipe(Flag.optional, Flag.withDescription("The login code the hub gave you. Without it, mk asks for it.")),
  device: Flag.String("device").pipe(Flag.withDefault("mk"), Flag.withDescription("A name for this session, e.g. the machine.")),
  api: apiFlag,
}, ({ code, device, api }) =>
  Effect.gen(function* () {
    const given = Option.isSome(code) ? code.value : yield* askForCode(api);
    const minekube = yield* client(api);
    const started = yield* refused(minekube.session.start({ payload: { code: given, device } }));
    yield* save(api, started);
    yield* Console.log(`Logged in as ${started.account.name} at ${api}, until ${DateTime.formatIsoDateUtc(DateTime.makeUnsafe(started.expiresAt))} at the latest`);
  })
).pipe(
  Command.withShortDescription("Log in with your Minecraft account"),
  Command.withDescription(
    "Log in with your Minecraft account: join the Minekube hub in Minecraft, click [Log in] in the chat, and give mk the code it shows, when it asks or with --code. " +
      "Without a terminal to ask at, as for a coding agent or in CI, pass --code.",
  ),
  Command.withExamples([
    { command: "mk login", description: "Ask for the code the hub shows" },
    { command: "mk login --code <code>", description: "Give it at once" },
  ]),
);

export const logoutCommand = Command.make("logout", { api: apiFlag }, ({ api }) =>
  Effect.gen(function* () {
    const sessions = yield* readSessions;
    if (sessions[api] === undefined) return yield* Console.log(`Not logged in at ${api}`);
    // Ends the session at the API; it is forgotten here even if the API has ended it already.
    yield* Effect.flatMap(accountApi(api), (client) => client.account.logout()).pipe(Effect.ignore);
    yield* save(api, undefined);
    yield* Console.log(`Logged out at ${api}`);
  })
).pipe(
  Command.withShortDescription("End this machine's session"),
  Command.withDescription("End this machine's session at the API and forget it here."),
);

export const whoamiCommand = Command.make("whoami", { api: apiFlag }, ({ api }) =>
  Effect.gen(function* () {
    const me = yield* refused(Effect.flatMap(accountApi(api), (client) => client.account.me()));
    yield* Console.log(`${me.name} (${me.id}) at ${api}`);
  })
).pipe(
  Command.withShortDescription("Show the account you are logged in as"),
  Command.withDescription("Show the Minecraft account mk is logged in as at the API."),
);
