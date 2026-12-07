/**
 * The accounts Prism Launcher (https://prismlauncher.org) has signed in, for `mk client --account`: read from its
 * `accounts.json` on every use, never written. The format is Prism's own (`launcher/minecraft/auth/AccountData.cpp`,
 * `formatVersion` 3): each account's Minecraft profile (`profile.id`, `profile.name`) and Minecraft access token
 * (`ygg.token`, valid until `ygg.exp`, in seconds since 1970), which Prism renews when it starts, and while it runs
 * once less than 12 hours are left. mk signs in to nothing itself: no Microsoft sign-in, no client ID of any app.
 *
 * The token is the account's: it is kept `Redacted` here, so no message, log or error shows it, and only the client's
 * process gets it, on its standard input (`client.ts`), to send where Minecraft sends it, Mojang's session server.
 * That client runs no bundles, which could read it.
 */
import { homedir } from "node:os";
import { Array, Config, Effect, FileSystem, Option, Path, Redacted, Result, Schema, String } from "effect";
import { Base64Url } from "effect/encoding";

export class PrismAccountUnusable extends Schema.TaggedError<PrismAccountUnusable, { readonly brand: unique symbol }>()("PrismAccountUnusable", {
  message: Schema.String,
}) {}

/** An account Prism Launcher keeps: its Minecraft profile and, while it has one, its access token. */
export interface PrismAccount {
  /** The Minecraft profile's name, the player's name in the game. */
  readonly name: string;
  /** The Minecraft profile's UUID, with dashes. */
  readonly uuid: string;
  /** A Microsoft account, which plays on online-mode servers, or one of Prism's offline accounts, which does not. */
  readonly kind: "microsoft" | "offline";
  /** Prism's default account. */
  readonly active: boolean;
  readonly ownsMinecraft: boolean;
  readonly token: Option.Option<Redacted.Redacted<string>>;
  /** When the token expires, in milliseconds since 1970. */
  readonly expires: Option.Option<number>;
}

/** What a client plays as: a Minecraft profile and its access token. */
export interface Session {
  readonly name: string;
  /** The profile's UUID without dashes, as Minecraft takes it in `--uuid`. */
  readonly uuid: string;
  readonly token: Redacted.Redacted<string>;
}

/**
 * The folders Prism Launcher may keep its data in, in the order Prism chooses them: `PRISMLAUNCHER_DATA_DIR` alone
 * when set, as for a portable Prism or one started with `--dir`; else the platform's data folder, and on Linux also
 * the Flatpak's and the Snap's.
 */
export const prismDirectories = (given: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly dataDir: Option.Option<string>;
  readonly xdgDataHome: Option.Option<string>;
  readonly appData: Option.Option<string>;
}): ReadonlyArray<string> => {
  if (Option.isSome(given.dataDir)) return [given.dataDir.value];
  if (given.platform === "win32") return [`${Option.getOrElse(given.appData, () => `${given.home}\\AppData\\Roaming`)}\\PrismLauncher`];
  if (given.platform === "darwin") return [`${given.home}/Library/Application Support/PrismLauncher`];
  return [
    `${Option.getOrElse(given.xdgDataHome, () => `${given.home}/.local/share`)}/PrismLauncher`,
    `${given.home}/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher`,
    `${given.home}/snap/prismlauncher/common`,
  ];
};

const Stored = Schema.Struct({
  type: Schema.String,
  active: Schema.optional(Schema.Boolean),
  profile: Schema.Struct({ id: Schema.String, name: Schema.String }),
  ygg: Schema.optional(Schema.Struct({ token: Schema.optional(Schema.String), exp: Schema.optional(Schema.Finite) })),
  entitlement: Schema.optional(Schema.Struct({ ownsMinecraft: Schema.Boolean })),
});
const AccountsFile = Schema.Struct({ formatVersion: Schema.Finite, accounts: Schema.Array(Schema.Unknown) });

// Options, not errors: a decoding error would quote what it read, and that may be a token.
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(AccountsFile));
const decodeAccount = Schema.decodeUnknownOption(Stored);
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ exp: Schema.Finite })));

/** The `exp` claim of a JWT, in seconds since 1970: when Prism has no `ygg.exp`, the token itself says when it expires. */
const expiryClaim = (token: string) =>
  Option.flatMap(Array.get(String.split(token, "."), 1), (payload) =>
    Option.flatMap(Result.getSuccess(Base64Url.decodeString(payload)), (json) => Option.map(decodeClaims(json), ({ exp }) => exp)));

/** `id` with dashes, as UUIDs are shown: Prism keeps them without. */
const dashed = String.replace(/^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i, "$1-$2-$3-$4-$5");

/**
 * The accounts in the text of Prism's `accounts.json`, those with a Minecraft profile; `file` names it in errors,
 * which never quote it.
 */
export const parseAccounts = ({ text, file }: { readonly text: string; readonly file: string }) =>
  Effect.gen(function* () {
    const parsed = decodeFile(text);
    if (Option.isNone(parsed)) return yield* PrismAccountUnusable.make({ message: `${file} is not an account list mk can read: it is not JSON with formatVersion and accounts.` });
    if (parsed.value.formatVersion !== 3) {
      return yield* PrismAccountUnusable.make({ message: `${file} has format version ${parsed.value.formatVersion}; mk reads version 3, Prism Launcher's since 2021.` });
    }
    return Array.getSomes(Array.map(parsed.value.accounts, (entry) =>
      Option.map(decodeAccount(entry), (stored): PrismAccount => {
        const token = Option.filter(Option.fromUndefinedOr(stored.ygg?.token), (value) => value !== "" && value !== "0" && value !== "offline");
        return {
          name: stored.profile.name,
          uuid: dashed(stored.profile.id),
          kind: stored.type === "MSA" ? "microsoft" : "offline",
          active: stored.active ?? false,
          // Prism takes a profile without an entitlement as one that owns the game.
          ownsMinecraft: stored.entitlement?.ownsMinecraft ?? true,
          token: Option.map(token, Redacted.make),
          expires: Option.map(
            Option.orElse(Option.fromUndefinedOr(stored.ygg?.exp), () => Option.flatMap(token, expiryClaim)),
            (seconds) => seconds * 1000,
          ),
        };
      })));
  });

/** Prism Launcher's accounts on this machine, from the first of its folders with an `accounts.json`, and that file. */
export const prismAccounts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = prismDirectories({
    platform: process.platform,
    home: homedir(),
    dataDir: yield* Config.option(Config.String("PRISMLAUNCHER_DATA_DIR")),
    xdgDataHome: yield* Config.option(Config.String("XDG_DATA_HOME")),
    appData: yield* Config.option(Config.String("APPDATA")),
  });
  const files = Array.map(directories, (directory) => path.join(directory, "accounts.json"));
  const found = yield* Effect.findFirst(files, (file) => fs.exists(file).pipe(Effect.orElseSucceed(() => false)));
  if (Option.isNone(found)) {
    return yield* PrismAccountUnusable.make({
      message: `Prism Launcher has no accounts.json in ${Array.join(directories, " or ")}: sign in with Prism Launcher first, or set PRISMLAUNCHER_DATA_DIR to its data folder.`,
    });
  }
  const text = yield* fs.readFileString(found.value).pipe(
    Effect.mapError(() => PrismAccountUnusable.make({ message: `mk cannot read ${found.value}.` })),
  );
  const accounts = yield* parseAccounts({ text, file: found.value });
  return { file: found.value, accounts };
});

const withoutDashes = (id: string) => String.toLowerCase(String.replaceAll(id, "-", ""));

/**
 * The account `given` names, by its player name (in any case) or its UUID (with or without dashes). A Microsoft
 * account goes before an offline one of the same name; two Microsoft accounts of one name need the UUID.
 */
export const chosenAccount = ({ accounts, given }: { readonly accounts: ReadonlyArray<PrismAccount>; readonly given: string }) => {
  const named = Array.filter(accounts, (account) => String.toLowerCase(account.name) === String.toLowerCase(given) || withoutDashes(account.uuid) === withoutDashes(given));
  const microsoft = Array.filter(named, (account) => account.kind === "microsoft");
  const candidates = microsoft.length > 0 ? microsoft : named;
  if (candidates.length > 1) {
    return Effect.fail(PrismAccountUnusable.make({
      message: `Prism Launcher has ${candidates.length} accounts named ${given}: give the UUID of one (mk client accounts lists them).`,
    }));
  }
  return Effect.fromOption(Array.head(candidates)).pipe(Effect.mapError(() =>
    PrismAccountUnusable.make({
      message: accounts.length === 0
        ? `Prism Launcher has no accounts: sign in to ${given} with Prism Launcher first.`
        : `Prism Launcher has no account ${given}; it has ${Array.join(Array.map(accounts, (account) => account.name), ", ")} (mk client accounts lists them).`,
    })
  ));
};

/** How long a token must still be valid for a client to start with it: long enough to prepare and join. */
export const validFor = 5 * 60 * 1000;

/**
 * Whether `token` has the shape of a Minecraft access token, a JWT: three base64url parts. Minecraft reads its
 * claims, and when it cannot it logs the whole token in its error; so mk passes no other.
 */
const jwtShaped = (token: Redacted.Redacted<string>) => /^[\w-]+\.[\w-]+\.[\w-]*$/.test(Redacted.value(token));

/** Why a client cannot play as `account` at `now`, in brief for a list and in full for an error; none when it can. */
export const problemOf = ({ account, now, shownTime }: { readonly account: PrismAccount; readonly now: number; readonly shownTime: (millis: number) => string }) => {
  const { name } = account;
  const refresh = (brief: string, full: string) => Option.some({ brief: `${brief}: open Prism Launcher once to refresh it`, message: `${full}: open Prism Launcher once to refresh ${name}.` });
  if (account.kind === "offline") {
    return Option.some({
      brief: "an offline account, which online-mode servers refuse",
      message: `${name} is an offline account in Prism Launcher, which online-mode servers refuse: mk client --name ${name} plays offline as it.`,
    });
  }
  if (!account.ownsMinecraft) return Option.some({ brief: "does not own Minecraft: Java Edition", message: `${name}'s Microsoft account does not own Minecraft: Java Edition.` });
  if (Option.isNone(account.token)) return refresh("no Minecraft token", `Prism Launcher has no Minecraft token for ${name}`);
  if (!jwtShaped(account.token.value)) return refresh("its token is no Minecraft access token", `Prism Launcher's token for ${name} is no Minecraft access token`);
  if (Option.isNone(account.expires)) return refresh("its token does not say when it expires", `Prism Launcher's Minecraft token for ${name} does not say when it expires`);
  const expires = account.expires.value;
  if (expires <= now) return refresh(`token expired at ${shownTime(expires)}`, `Prism Launcher's Minecraft token for ${name} expired at ${shownTime(expires)}`);
  if (expires < now + validFor) {
    return refresh(`token expires at ${shownTime(expires)}, too soon to start a client`, `Prism Launcher's Minecraft token for ${name} expires at ${shownTime(expires)}, too soon to start a client`);
  }
  return Option.none();
};

/** What a client plays as with `account` at `now`, or why it cannot: offline, without the game, no token, or one that expires. */
export const sessionOf = (given: { readonly account: PrismAccount; readonly now: number; readonly shownTime: (millis: number) => string }) =>
  Option.match(problemOf(given), {
    onSome: ({ message }) => Effect.fail(PrismAccountUnusable.make({ message })),
    onNone: () =>
      Option.match(given.account.token, {
        onNone: () => Effect.fail(PrismAccountUnusable.make({ message: `Prism Launcher has no Minecraft token for ${given.account.name}.` })),
        onSome: (token) => Effect.succeed<Session>({ name: given.account.name, uuid: withoutDashes(given.account.uuid), token }),
      }),
  });
