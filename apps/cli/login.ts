import { Console, DateTime, Effect, Option, Schema } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { accountApi, client, readSessions, save } from "@minekube/alchemy/Account";
import { apiFlag } from "./minekube-api.ts";
import { refused } from "@minekube/alchemy/Manager";
import { jsonFlag, Output, printJson } from "./output.ts";
import { Player } from "@minekube/network/Registry";

/** `mk whoami --json`: the account, and the API it is logged in at. */
const WhoAmI = Schema.Struct({ ...Player.fields, api: Schema.String });
import { afterLogin } from "./start.ts";

// Accounts (docs/network.md, "Konten"): `mk login` redeems a one-time code a Minekube login server gave the
// player for a session (`account.ts` keeps it).

/** Where players get a login code at `api`, if it says. */
const hubOf = (api: string) =>
  Effect.flatMap(client(api), (minekube) => minekube.session.hub()).pipe(Effect.map((answer) => Option.fromUndefinedOr(answer.address)), Effect.orElseSucceed(() => Option.none<string>()));

/** How to get a login code, in a sentence. */
const howToGetCode = (hub: Option.Option<string>) =>
  Option.match(hub, {
    onNone: () => "Join the Minekube API's login server in Minecraft and click [Log in] in the chat for a code",
    onSome: (address) => `Join ${address} in Minecraft: Java Edition and click [Log in] in the chat for a code`,
  });

class NeedsCode extends Schema.TaggedError<NeedsCode, { readonly brand: unique symbol }>()("NeedsCode", { how: Schema.String }) {
  override get message() {
    return `mk login needs a code here, as nobody can type it in. ${this.how}, then run mk login --code <code>.`;
  }
}

/** A login code a person types, after saying where to get one; without a terminal, how to pass one instead. */
const askForCode = Effect.fn("askForCode")(function* (given: { readonly api: string; readonly interactive: boolean }) {
  const hub = yield* hubOf(given.api);
  const how = howToGetCode(hub);
  if (!given.interactive) return yield* NeedsCode.make({ how });
  yield* Console.log(`${how}.`);
  return yield* Prompt.String({ message: "Login code" });
});

/** Logs in at `api` with `code`, else one a person types; without a terminal to ask at, it says how to get one. */
export const logIn = Effect.fn("logIn")(function* (given: { readonly api: string; readonly code: Option.Option<string>; readonly device: string }) {
  const { api, device } = given;
  const output = yield* Output;
  const code = Option.isSome(given.code) ? given.code.value : yield* askForCode({ api, interactive: output.interactive });
  const minekube = yield* client(api);
  const started = yield* refused(minekube.session.start({ payload: { code, device } }));
  yield* save(api, started);
  yield* Console.log(`Logged in as ${started.account.name} at ${api}, until ${DateTime.formatIsoDateUtc(DateTime.makeUnsafe(started.expiresAt))} at the latest.`);
});

export const loginCommand = Command.make("login", {
  code: Flag.String("code").pipe(Flag.optional, Flag.withMetavar("code"), Flag.withDescription("The login code the hub gave you. Without it, mk asks for it.")),
  device: Flag.String("device").pipe(Flag.withDefault("mk"), Flag.withMetavar("name"), Flag.withDescription("A name for this session, e.g. the machine.")),
  api: apiFlag,
}, ({ code, device, api }) =>
  Effect.gen(function* () {
    yield* logIn({ api, code, device });
    yield* afterLogin(api);
  })
).pipe(
  Command.withShortDescription("Log in with your Minecraft account"),
  Command.withDescription(
    "Log in with your Minecraft account: join the Minekube hub in Minecraft, click [Log in] in the chat, and give mk the code it shows, when it asks or with --code. " +
      "Then mk asks what you want to do next: create a game, open one, or see where to play. Without a terminal to ask at, as for a coding agent or in CI, pass --code.",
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

export const whoamiCommand = Command.make("whoami", { json: jsonFlag, api: apiFlag }, ({ json, api }) =>
  Effect.gen(function* () {
    const me = yield* refused(Effect.flatMap(accountApi(api), (client) => client.account.me()));
    if (json) return yield* printJson(WhoAmI)({ ...me, api });
    yield* Console.log(`${me.name} (${me.id}) at ${api}`);
  })
).pipe(
  Command.withShortDescription("Show the account you are logged in as"),
  Command.withDescription("Show the Minecraft account mk is logged in as at the API."),
);
