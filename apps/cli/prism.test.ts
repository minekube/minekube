/**
 * `mk client --account` reads Prism Launcher's accounts.json: fixtures in Prism's format only, never a real account.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Clock, ConfigProvider, DateTime, Effect, FileSystem, Option, Path, Record, Redacted, Result, Schema, type Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientProcess, launchClass, withoutToken } from "./client.ts";
import { chosenAccount, parseAccounts, type PrismAccount, prismAccounts, prismDirectories, sessionOf, validFor } from "./prism.ts";

const now = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-07T12:00:00Z"));
const hour = 3600;
const seconds = (millis: number) => Math.floor(millis / 1000);
const shownTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const json = (value: unknown) => Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value));

/** A fake token in the shape of a Minecraft access token, a JWT; `who` makes it its own. */
const fakeJwt = (who: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(`{"fake":"${who}"}`).toString("base64url")}.ZmFrZS1zaWduYXR1cmU`;

/** Tokens no assertion may find in anything mk prints. */
const tokens = { notch: fakeJwt("notch"), alex: fakeJwt("alex"), jeb: fakeJwt("jeb"), plain: "fake-token-not-a-jwt-4b5c6d" };
const noToken = (text: string) => {
  for (const token of Record.values(tokens)) expect(text).not.toContain(token);
};

const profile = (id: string, name: string) => ({ id, name, skin: { id: "", url: "", variant: "" }, capes: [] });

/** accounts.json as Prism Launcher writes it (`AccountData::saveState`, formatVersion 3), its tokens issued an hour before `at`. */
const fixtureAt = (at: number) => {
  const issued = seconds(at) - hour;
  return {
    formatVersion: 3,
    accounts: [
      {
        type: "MSA",
        active: true,
        "msa-client-id": "",
        msa: { iat: issued, exp: issued + 90 * 24 * hour, token: "fake-msa-token", refresh_token: "fake-msa-refresh" },
        utoken: { iat: issued, exp: issued + 24 * hour, token: "fake-user-token", extra: { uhs: "1" } },
        "xrp-mc": { iat: issued, exp: issued + 24 * hour, token: "fake-xsts-token" },
        ygg: { iat: issued, exp: issued + 24 * hour, token: tokens.notch, extra: { clientToken: "c", userName: "u" } },
        profile: profile("069a79f444e94726a5befca90e38aaf5", "Notch"),
        entitlement: { ownsMinecraft: true, canPlayMinecraft: true },
      },
      { type: "MSA", ygg: { iat: issued - 24 * hour, exp: issued, token: tokens.alex }, profile: profile("6ab4317889fd490597f60f67d9d76fd9", "Alex") },
      { type: "MSA", ygg: { iat: issued, exp: seconds(at) + 60, token: fakeJwt("soon") }, profile: profile("853c80ef3c3749fdaa49938b674adae6", "Soon") },
      { type: "MSA", ygg: { iat: issued, exp: issued + 24 * hour, token: tokens.plain }, profile: profile("0f3c1b2a4d5e6f708192a3b4c5d6e7f8", "Plain") },
      { type: "MSA", profile: profile("f84c6a790a4e45e0879bcd49ebd4c4e2", "Herobrine") },
      {
        type: "MSA",
        ygg: { exp: issued + 24 * hour, token: tokens.jeb },
        profile: profile("853c80ef3c3749fdaa49938b674adae7", "jeb_"),
        entitlement: { ownsMinecraft: false, canPlayMinecraft: false },
      },
      { type: "Offline", ygg: { iat: issued, token: "0" }, profile: profile("8667ba71b85a4004af54457a9734eed7", "Steve") },
      // Signed in to Microsoft, but no Minecraft profile yet: Prism keeps it, and mk skips it.
      { type: "MSA", ygg: { token: "fake-token-noprofile" } },
    ],
  };
};
const fixture = fixtureAt(now);

const file = "/prism/accounts.json";
const accounts = (): ReadonlyArray<PrismAccount> => Effect.runSync(parseAccounts({ text: json(fixture), file }));
const failure = <A>(effect: Effect.Effect<A, { readonly message: string }>) => {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isSuccess(result)) throw new Error("expected a failure");
  return result.failure.message;
};
const named = (name: string) => Option.getOrThrow(Array.findFirst(accounts(), (account) => account.name === name));

describe("Prism Launcher's folders", () => {
  const given = { home: "/home/me", dataDir: Option.none(), xdgDataHome: Option.none(), appData: Option.none() };

  test("each platform's data folder, and on Linux the Flatpak's and the Snap's", () => {
    expect(prismDirectories({ ...given, platform: "darwin", home: "/Users/me" })).toEqual(["/Users/me/Library/Application Support/PrismLauncher"]);
    expect(prismDirectories({ ...given, platform: "linux" })).toEqual([
      "/home/me/.local/share/PrismLauncher",
      "/home/me/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher",
      "/home/me/snap/prismlauncher/common",
    ]);
    expect(prismDirectories({ ...given, platform: "linux", xdgDataHome: Option.some("/data") })[0]).toBe("/data/PrismLauncher");
    expect(prismDirectories({ ...given, platform: "win32", home: "C:\\Users\\me", appData: Option.some("C:\\Users\\me\\AppData\\Roaming") }))
      .toEqual(["C:\\Users\\me\\AppData\\Roaming\\PrismLauncher"]);
  });

  test("PRISMLAUNCHER_DATA_DIR alone when set, as for a portable Prism", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(prismDirectories({ ...given, platform, dataDir: Option.some("/portable/prism") })).toEqual(["/portable/prism"]);
    }
  });
});

describe("accounts.json", () => {
  test("each account with a Minecraft profile: its name, UUID with dashes, kind, token and when it expires", () => {
    const read = accounts();
    expect(Array.map(read, (account) => [account.name, account.uuid, account.kind, account.active, account.ownsMinecraft])).toEqual([
      ["Notch", "069a79f4-44e9-4726-a5be-fca90e38aaf5", "microsoft", true, true],
      ["Alex", "6ab43178-89fd-4905-97f6-0f67d9d76fd9", "microsoft", false, true],
      ["Soon", "853c80ef-3c37-49fd-aa49-938b674adae6", "microsoft", false, true],
      ["Plain", "0f3c1b2a-4d5e-6f70-8192-a3b4c5d6e7f8", "microsoft", false, true],
      ["Herobrine", "f84c6a79-0a4e-45e0-879b-cd49ebd4c4e2", "microsoft", false, true],
      ["jeb_", "853c80ef-3c37-49fd-aa49-938b674adae7", "microsoft", false, false],
      ["Steve", "8667ba71-b85a-4004-af54-457a9734eed7", "offline", false, true],
    ]);
    const notch = named("Notch");
    expect(Option.map(notch.token, Redacted.value)).toEqual(Option.some(tokens.notch));
    expect(notch.expires).toEqual(Option.some((seconds(now) + 23 * hour) * 1000));
    // Offline accounts carry Prism's placeholder, "0", which is no token.
    expect(named("Steve").token).toEqual(Option.none());
  });

  test("a token's expiry from its exp claim when Prism has none, and none when neither says", () => {
    const claimed = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(`{"exp":${seconds(now) + hour}}`).toString("base64url")}.ZmFrZS1zaWduYXR1cmU`;
    const text = json({
      formatVersion: 3,
      accounts: [
        { type: "MSA", ygg: { token: claimed }, profile: profile("069a79f444e94726a5befca90e38aaf5", "Notch") },
        { type: "MSA", ygg: { token: tokens.alex }, profile: profile("6ab4317889fd490597f60f67d9d76fd9", "Alex") },
      ],
    });
    const [notch, alex] = Effect.runSync(parseAccounts({ text, file }));
    expect(notch?.expires).toEqual(Option.some((seconds(now) + hour) * 1000));
    expect(alex?.expires).toEqual(Option.none());
    const unknown = sessionOf({ account: Option.getOrThrow(Option.fromUndefinedOr(alex)), now, shownTime }).pipe(failure);
    expect(unknown).toBe("Prism Launcher's Minecraft token for Alex does not say when it expires: open Prism Launcher once to refresh Alex.");
  });

  test("a token never shows, inspected or as JSON", () => {
    noToken(`${json(accounts())} ${Bun.inspect(accounts())}`);
  });

  test("another format, or no JSON, is refused without quoting the file", () => {
    expect(parseAccounts({ text: json({ ...fixture, formatVersion: 2 }), file }).pipe(failure))
      .toBe("/prism/accounts.json has format version 2; mk reads version 3, Prism Launcher's since 2021.");
    const broken = parseAccounts({ text: `{"accounts": [{"ygg": {"token": "${tokens.notch}"`, file }).pipe(failure);
    expect(broken).toBe("/prism/accounts.json is not an account list mk can read: it is not JSON with formatVersion and accounts.");
    noToken(broken);
  });
});

describe("choosing an account", () => {
  test("by its name in any case, or its UUID with or without dashes", () => {
    for (const given of ["Notch", "notch", "069a79f4-44e9-4726-a5be-fca90e38aaf5", "069A79F444E94726A5BEFCA90E38AAF5"]) {
      const chosen = Effect.runSync(chosenAccount({ accounts: accounts(), given }));
      expect(chosen.name).toBe("Notch");
    }
    expect(chosenAccount({ accounts: accounts(), given: "Dinnerbone" }).pipe(failure))
      .toBe("Prism Launcher has no account Dinnerbone; it has Notch, Alex, Soon, Plain, Herobrine, jeb_, Steve (mk client accounts lists them).");
    expect(chosenAccount({ accounts: [], given: "Notch" }).pipe(failure)).toBe("Prism Launcher has no accounts: sign in to Notch with Prism Launcher first.");
  });

  test("a Microsoft account before an offline one of its name, and the UUID when two Microsoft accounts share one", () => {
    const notch = named("Notch");
    const offline: PrismAccount = { ...named("Steve"), name: "Notch", active: true };
    const chosen = Effect.runSync(chosenAccount({ accounts: [offline, notch], given: "notch" }));
    expect([chosen.kind, chosen.uuid]).toEqual(["microsoft", notch.uuid]);
    const twin: PrismAccount = { ...named("Alex"), name: "Notch" };
    expect(chosenAccount({ accounts: [offline, notch, twin], given: "Notch" }).pipe(failure))
      .toBe("Prism Launcher has 2 accounts named Notch: give the UUID of one (mk client accounts lists them).");
    const byUuid = Effect.runSync(chosenAccount({ accounts: [offline, notch, twin], given: twin.uuid }));
    expect(byUuid.uuid).toBe(twin.uuid);
  });

  test("plays as a Microsoft account that owns the game with a token valid for a while, and says why not otherwise", () => {
    const session = Effect.runSync(sessionOf({ account: named("Notch"), now, shownTime }));
    expect([session.name, session.uuid, Redacted.value(session.token)]).toEqual(["Notch", "069a79f444e94726a5befca90e38aaf5", tokens.notch]);
    const reasons = Array.map(["Alex", "Soon", "Plain", "Herobrine", "jeb_", "Steve"], (name) => sessionOf({ account: named(name), now, shownTime }).pipe(failure));
    expect(reasons).toEqual([
      `Prism Launcher's Minecraft token for Alex expired at ${shownTime(now - hour * 1000)}: open Prism Launcher once to refresh Alex.`,
      `Prism Launcher's Minecraft token for Soon expires at ${shownTime(now + 60_000)}, too soon to start a client: open Prism Launcher once to refresh Soon.`,
      // Minecraft would log a token it cannot read, whole: mk passes none.
      "Prism Launcher's token for Plain is no Minecraft access token: open Prism Launcher once to refresh Plain.",
      "Prism Launcher has no Minecraft token for Herobrine: open Prism Launcher once to refresh Herobrine.",
      "jeb_'s Microsoft account does not own Minecraft: Java Edition.",
      "Steve is an offline account in Prism Launcher, which online-mode servers refuse: mk client --name Steve plays offline as it.",
    ]);
    noToken(Array.join(reasons, "\n"));
    expect(validFor).toBe(5 * 60 * 1000);
  });
});

describe("the client's process", () => {
  const client = {
    jvm: ["-Djava.library.path=/natives", "-cp", "/a.jar:/launch.jar"],
    mainClass: "net.fabricmc.loader.impl.launch.knot.KnotClient",
    game: ["--username", "Notch", "--accessToken", "", "--uuid", "069a79f444e94726a5befca90e38aaf5", "--userType", "msa"],
  };

  test("an account's token goes on standard input through the launch class, never on the command line", () => {
    const session = Option.some({ name: "Notch", uuid: "069a79f444e94726a5befca90e38aaf5", token: Redacted.make(tokens.notch) });
    const { args, input } = clientProcess({ ...client, session });
    expect(args).toEqual([
      "-Xmx2G", "-Djava.library.path=/natives", "-cp", "/a.jar:/launch.jar",
      launchClass, client.mainClass, "--username", "Notch", "--uuid", "069a79f444e94726a5befca90e38aaf5", "--userType", "msa",
    ]);
    noToken(Array.join(args, " "));
    expect(Option.map(input, Redacted.value)).toEqual(Option.some(`--accessToken\n${tokens.notch}\n`));
  });

  test("an offline client starts as before: its main class, its arguments, nothing on standard input", () => {
    const offline = { ...client, game: ["--username", "Bot", "--accessToken", "0"] };
    expect(clientProcess({ ...offline, session: Option.none() })).toEqual({
      args: ["-Xmx2G", ...client.jvm, client.mainClass, "--username", "Bot", "--accessToken", "0"],
      input: Option.none(),
    });
    expect(withoutToken(["--accessToken", "x", "--demo"])).toEqual(["--demo"]);
  });
});

/** `mk` with Prism Launcher's data in `prism`, as a person runs it: its output, both streams, and its exit code. */
const mk = (prism: string, ...args: ReadonlyArray<string>) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cli = new URL("./cli.ts", import.meta.url).pathname;
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], {
      env: { PRISMLAUNCHER_DATA_DIR: prism, MK_OUTPUT: "human", NO_COLOR: "1" },
      extendEnv: true,
      stdin: "ignore",
    }));
    const output = yield* Stream.mkString(Stream.decodeText(handle.all));
    const code: number = yield* handle.exitCode;
    return { code, output };
  }));

/** A Prism Launcher data folder whose accounts.json has tokens issued an hour ago, as the CLI's clock tells it. */
const prismFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-prism-" });
  const current = yield* Clock.currentTimeMillis;
  yield* fs.writeFileString(path.join(folder, "accounts.json"), json(fixtureAt(current)));
  return folder;
});

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

const Listed = Schema.fromJsonString(Schema.Struct({ accounts: Schema.Array(Schema.Struct({ name: Schema.String, unusable: Schema.NullOr(Schema.String) })) }));

describe("mk client accounts and --account", () => {
  test("lists each account and whether it plays, never a token, and reads PRISMLAUNCHER_DATA_DIR", () =>
    run(Effect.gen(function* () {
      const prism = yield* prismFolder;
      const listed = yield* mk(prism, "client", "accounts");
      expect(listed.code).toBe(0);
      expect(listed.output).toMatch(/^Notch {6}069a79f4-44e9-4726-a5be-fca90e38aaf5 {2}plays online, its token valid until .+ \(Prism's default\)$/m);
      expect(listed.output).toMatch(/^Alex {7}6ab43178-89fd-4905-97f6-0f67d9d76fd9 {2}token expired at .+: open Prism Launcher once to refresh it$/m);
      expect(listed.output).toContain("Herobrine  f84c6a79-0a4e-45e0-879b-cd49ebd4c4e2  no Minecraft token: open Prism Launcher once to refresh it\n");
      expect(listed.output).toContain("jeb_       853c80ef-3c37-49fd-aa49-938b674adae7  does not own Minecraft: Java Edition\n");
      expect(listed.output).toContain("Steve      8667ba71-b85a-4004-af54-457a9734eed7  an offline account, which online-mode servers refuse\n");
      expect(listed.output).toContain(`From ${prism}/accounts.json, read only. mk client --account <name> plays as one.`);
      const asJson = yield* mk(prism, "client", "accounts", "--json");
      const parsed = yield* Schema.decodeEffect(Listed)(asJson.output);
      expect(Array.map(parsed.accounts, (account) => [account.name, account.unusable === null])).toEqual([
        ["Notch", true], ["Alex", false], ["Soon", false], ["Plain", false], ["Herobrine", false], ["jeb_", false], ["Steve", false],
      ]);
      noToken(listed.output + asJson.output);
    })), 60_000);

  test("--account refuses an account it cannot play as before it asks the daemon, and never shows a token", () =>
    run(Effect.gen(function* () {
      const prism = yield* prismFolder;
      const expired = yield* mk(prism, "client", "--account", "Alex", "--daemon", "http://127.0.0.1:9");
      expect(expired.output).toContain("Prism Launcher's Minecraft token for Alex expired at");
      expect(expired.output).toContain("open Prism Launcher once to refresh Alex.");
      expect(expired.code).not.toBe(0);
      // One it can play as gets as far as the daemon, which is not there.
      const usable = yield* mk(prism, "client", "--account", "notch", "--daemon", "http://127.0.0.1:9");
      expect(usable.output).toContain("No daemon at http://127.0.0.1:9.");
      const elsewhere = `${prism}-elsewhere`;
      const missing = yield* mk(elsewhere, "client", "accounts");
      expect(missing.output).toContain(`Prism Launcher has no accounts.json in ${elsewhere}: sign in with Prism Launcher first, or set PRISMLAUNCHER_DATA_DIR to its data folder.`);
      noToken(expired.output + usable.output + missing.output);
    })), 60_000);

  test("prismAccounts reads the folder PRISMLAUNCHER_DATA_DIR names", () =>
    run(Effect.gen(function* () {
      const prism = yield* prismFolder;
      const configured = ConfigProvider.layer(ConfigProvider.fromEnvRecord({ PRISMLAUNCHER_DATA_DIR: prism }));
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the configuration this test gives it.
      const { file: read, accounts: found } = yield* prismAccounts.pipe(Effect.provide(configured));
      expect([read, found.length]).toEqual([`${prism}/accounts.json`, 7]);
    })));
});
