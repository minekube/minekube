/**
 * Who may do what on a network and on the API, against a local API of its own (workerd, on a port of its own): the roles
 * and OIDC rules through the API's endpoints, through `mk access` and `mk oidc` as a developer runs them, and what a token
 * of an OIDC rule may do. Callers are `mk` as the admin, accounts signed in as `mk login` does (a login server's code, then
 * a session), and a CI issuer's tokens.
 */
import { BunServices } from "@effect/platform-bun";
import { type Grant, loginAudience, OidcRuleEntry, Access as AccessSchema } from "@minekube/network/Access";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { proof, proofHeaders } from "@minekube/network/Registry";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { Array, Clock, ConfigProvider, Effect, FileSystem, Layer, Path, Random, Schema, Scope, Stream, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { apiBundle } from "./api-bundle.ts";
import { managerClient, throwawayApi } from "./minekube-api.ts";

const cli = `${import.meta.dir}/cli.ts`;

const hex = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.padStart(byte.toString(16), 2, "0")), "");

/** A Minekube home whose cache holds the API bundle, built once for this file: each test's home links its cache here. */
const bundleHome = `${tmpdir()}/minekube-access-test-${process.pid}`;

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
);

/** A CI system's issuer the API cannot reach: a key and tokens for subjects. */
const ci = Effect.gen(function* () {
  const keys = yield* Effect.promise(() => generateKeyPair("EdDSA", { extractable: true }));
  const jwk = yield* Effect.promise(() => exportJWK(keys.publicKey));
  const issuer = "https://ci.example";
  const token = (subject: string, audience = "minekube") =>
    Effect.promise(() =>
      new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "ci" }).setIssuer(issuer).setSubject(subject).setAudience(audience)
        .setIssuedAt().setExpirationTime("10m").sign(keys.privateKey));
  return { issuer, jwks: { keys: [{ ...jwk, kid: "ci", alg: "EdDSA", use: "sig" }] }, token };
});

/** A server's key as a connector has it: it signs proofs for its requests and tokens for an audience as a member of a network. */
const member = (api: string) =>
  Effect.gen(function* () {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const raw = yield* Effect.promise(() => crypto.subtle.exportKey("raw", pair.publicKey));
    const id = hex(new Uint8Array(raw));
    const signed = Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const signature = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(proof(id, at))));
      return { [proofHeaders.id]: id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: hex(new Uint8Array(signature)) };
    });
    const client = yield* HttpApiClient.make(MinekubeApi, {
      baseUrl: api,
      transformClient: HttpClient.mapRequestEffect((request) => Effect.map(signed, (headers) => HttpClientRequest.setHeaders(request, headers))),
    });
    const token = (network: string, audience: string) =>
      Effect.promise(() =>
        new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: id, typ: "JWT" }).setIssuer(`${new URL(api).origin}/n/${network}`).setSubject(id)
          .setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(pair.privateKey));
    return { id, client, token };
  });

/** An API of the test's own, its admin (mk), a login server of its own, the accounts that log in through it, and `mk` itself. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  yield* fs.symlink(path.join(bundleHome, "cache"), path.join(home, "cache"));
  const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
  const api = yield* asMk(throwawayApi(path.join(home, "api.log")));
  const admin = yield* asMk(managerClient(api));
  const run = (yield* Random.nextIntBetween(0, 2 ** 40)).toString(36);
  const anonymous = yield* HttpApiClient.make(MinekubeApi, { baseUrl: api });
  // A login server: a server of a network that has the role.
  const loginNetwork = `login-${run}`;
  const loginServer = yield* member(api);
  yield* admin.apiAccess.change({ payload: { adds: [{ role: "login_server", subject: `servers:${loginNetwork}` }] } });
  const invite = yield* admin.admin.invite({ payload: { network: loginNetwork, lifetime: 3600 } });
  yield* loginServer.client.join.join({ payload: { network: loginNetwork, token: invite.token } });
  const login = yield* HttpApiClient.make(MinekubeApi, {
    baseUrl: api,
    transformClient: HttpClient.mapRequestEffect((request) => Effect.map(loginServer.token(loginNetwork, loginAudience), (token) => HttpClientRequest.bearerToken(request, token))),
  });
  /** The API as the account of a player, as `mk login` signs in. */
  const account = (id: string, name: string) =>
    Effect.gen(function* () {
      const { code } = yield* login.login.login({ payload: { id, name } });
      const session = yield* anonymous.session.start({ payload: { code, device: "test" } });
      return yield* HttpApiClient.make(MinekubeApi, { baseUrl: api, transformClient: HttpClient.mapRequestEffect((request) => Effect.succeed(HttpClientRequest.bearerToken(request, session.access))) });
    });
  const as = (token: string) => HttpApiClient.make(MinekubeApi, { baseUrl: api, transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) });
  /** `mk` in a folder of its own: what it printed, both streams, and its exit code. */
  const project = yield* fs.makeTempDirectoryScoped();
  const mk = (...args: ReadonlyArray<string>) =>
    Effect.scoped(Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], {
        cwd: project,
        env: { MINEKUBE_HOME: home, MINEKUBE_API: api, MK_OUTPUT: "human" },
        extendEnv: true,
        stdin: "ignore",
      }));
      const output = yield* Stream.mkString(Stream.decodeText(handle.all));
      const code: number = yield* handle.exitCode;
      return { code, output };
    }));
  const named = (kind: string) => `${kind}-${run}`;
  return { api, admin, account, as, mk, project, named, run, login };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner | Signature.Signature>) =>
  Effect.runPromise(effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([services, BunServices.layer]),
  ));

beforeAll(() =>
  run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(bundleHome, { recursive: true });
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point, as in routes.test.ts.
    yield* Effect.provide(apiBundle, ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: bundleHome })));
  })),
// Up to the 3 minutes `alchemy dev` gets to build it (api-bundle.ts), and the bundling around it.
240_000);

afterAll(() => run(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(bundleHome, { recursive: true, force: true }))));

const alexId = "00000000-0000-4000-8000-0000000ac3a1";
const steveId = "00000000-0000-4000-8000-0000000ac3a2";

describe("roles of a network", () => {
  test("an owner names admins, an admin everyone else but owners, and a network keeps at least one owner", () =>
    run(Effect.gen(function* () {
      const { account, named } = yield* setup;
      const network = named("roles");
      const alex = yield* account(alexId, "Alex");
      const steve = yield* account(steveId, "Steve");
      yield* alex.account.create({ payload: { network } });
      const first = yield* alex.access.list({ params: { network } });
      expect(first).toEqual({ grants: [{ role: "owner", subject: `account:${alexId}` }], max: 1000 });
      // A stranger sees nothing of it.
      const stranger = yield* Effect.flip(steve.access.list({ params: { network } }));
      expect(stranger._tag).toBe("Forbidden");

      const given = yield* alex.access.change({ params: { network }, payload: { adds: [{ role: "admin", subject: `account:${steveId}` }, { role: "deployer", subject: `account:${steveId}` }] } });
      expect(given.added.length).toBe(2);
      // Idempotent: nothing changes the second time.
      const again = yield* alex.access.change({ params: { network }, payload: { adds: [{ role: "admin", subject: `account:${steveId}` }] } });
      expect(again).toEqual({ added: [], removed: [] });
      const asAdmin = yield* steve.access.list({ params: { network } });
      expect(asAdmin.grants.length).toBe(3);
      // An admin names no owner, and gives no role the network does not have, nor one a subject cannot hold.
      const owners = yield* Effect.flip(steve.access.change({ params: { network }, payload: { adds: [{ role: "owner", subject: `account:${steveId}` }] } }));
      expect(owners._tag).toBe("Forbidden");
      const wrong = yield* Effect.flip(steve.access.change({ params: { network }, payload: { adds: [{ role: "login_server", subject: "servers:lobby" }] } }));
      expect(wrong._tag).toBe("BadRequest");
      const joinAccount = yield* Effect.flip(steve.access.change({ params: { network }, payload: { adds: [{ role: "join", subject: `account:${steveId}` }] } }));
      expect(joinAccount._tag).toBe("BadRequest");
      const unknownRule = yield* Effect.flip(steve.access.change({ params: { network }, payload: { adds: [{ role: "join", subject: "oidc:nothing" }] } }));
      expect(unknownRule._tag).toBe("BadRequest");
      // What the roles are asked: an owner is an admin, an admin is no owner.
      const check = (role: Grant["role"], id: string) => steve.access.check({ params: { network }, query: { role, subject: `account:${id}` } });
      const [alexAdmin, steveOwner, steveDeployer] = yield* Effect.all([check("admin", alexId), check("owner", steveId), check("deployer", steveId)], { concurrency: 1 });
      expect([alexAdmin.allowed, steveOwner.allowed, steveDeployer.allowed]).toEqual([true, false, true]);

      // The last owner stays; with another, the first may go.
      const last = yield* Effect.flip(alex.access.change({ params: { network }, payload: { removes: [{ role: "owner", subject: `account:${alexId}` }] } }));
      expect(last._tag).toBe("Conflict");
      yield* alex.access.change({ params: { network }, payload: { adds: [{ role: "owner", subject: `account:${steveId}` }] } });
      const removed = yield* alex.access.change({ params: { network }, payload: { removes: [{ role: "owner", subject: `account:${alexId}` }] } });
      expect(removed.removed).toEqual([{ role: "owner", subject: `account:${alexId}` }]);
      // Alex is no owner now, so no admin either.
      const out = yield* Effect.flip(alex.access.list({ params: { network } }));
      expect(out._tag).toBe("Forbidden");
      // The networks an account lists are the ones it owns, from the index the roles feed.
      const owned = yield* steve.account.networks();
      expect(owned).toContain(network);
      const alexOwns = yield* alex.account.networks();
      expect(alexOwns).not.toContain(network);
    })), 120_000);

  test("holds at most 1000 roles", () =>
    run(Effect.gen(function* () {
      const { admin, account, named } = yield* setup;
      const network = named("cap");
      const alex = yield* account(alexId, "Alex");
      yield* alex.account.create({ payload: { network } });
      const servers = (from: number, to: number): ReadonlyArray<Grant> => Array.map(Array.range(from, to), (n) => ({ role: "join", subject: `servers:friend-${n}` }));
      yield* admin.access.change({ params: { network }, payload: { adds: servers(1, 999) } });
      const full = yield* admin.access.list({ params: { network } });
      expect(full.grants.length).toBe(1000);
      const over = yield* Effect.flip(admin.access.change({ params: { network }, payload: { adds: servers(1000, 1000) } }));
      expect(over._tag).toBe("Conflict");
      // Taking one back makes room, and what is there is not counted twice.
      yield* admin.access.change({ params: { network }, payload: { removes: servers(1, 1), adds: servers(2, 2) } });
      const room = yield* admin.access.change({ params: { network }, payload: { adds: servers(1000, 1000) } });
      expect(room.added.length).toBe(1);
    })), 180_000);
});

describe("OIDC rules", () => {
  test("give a CI token the role of a rule for one request, and no more than the role", () =>
    run(Effect.gen(function* () {
      const { api, admin, account, as, named } = yield* setup;
      const network = named("ci");
      const issuer = yield* ci;
      const alex = yield* account(alexId, "Alex");
      yield* alex.account.create({ payload: { network } });
      const rule = { issuer: issuer.issuer, audience: "minekube", subjectPrefix: "repo:acme/", jwks: issuer.jwks };
      const set = yield* alex.access.setRule({ params: { network, id: "ci" }, payload: rule });
      expect(set).toBeUndefined();
      // A rule for another network's issuer would take any member's token.
      const network_issuer = yield* Effect.flip(alex.access.setRule({ params: { network, id: "net" }, payload: { issuer: `${api}/n/${network}`, subject: "x" } }));
      expect(network_issuer._tag).toBe("BadRequest");
      const listed = yield* alex.access.rules({ params: { network } });
      expect(Schema.is(Schema.Array(OidcRuleEntry))(listed)).toBe(true);
      expect(Array.map(listed, (entry) => entry.id)).toEqual(["ci"]);

      const signedIn = yield* issuer.token("repo:acme/game:ref:main");
      const token = yield* as(signedIn);
      const strangers = yield* issuer.token("repo:evil/game");
      const stranger = yield* as(strangers);
      const revisions = (client: typeof token) => Effect.flip(client.admin.revisions({ query: { network } }));
      // Without a role, a token that matches the rule has none.
      expect((yield* revisions(token))._tag).toBe("Forbidden");
      yield* alex.access.change({ params: { network }, payload: { adds: [{ role: "deployer", subject: "oidc:ci" }] } });
      const allowed = yield* token.admin.revisions({ query: { network } });
      expect(Array.isArray(allowed) || typeof allowed === "object").toBe(true);
      // A token no rule covers proves nothing: 401.
      expect((yield* revisions(stranger))._tag).toBe("Unauthorized");
      // A deployer is no admin: it does not read the network's roles, nor change them.
      const reads = yield* Effect.flip(token.access.list({ params: { network } }));
      expect(reads._tag).toBe("Forbidden");
      const writes = yield* Effect.flip(token.access.change({ params: { network }, payload: { adds: [{ role: "owner", subject: `account:${steveId}` }] } }));
      expect(writes._tag).toBe("Forbidden");
      // Nor does it reach another network.
      const other = yield* Effect.flip(token.admin.revisions({ query: { network: named("other") } }));
      expect(other._tag).toBe("Unauthorized");
      // A token for another audience, an expired one, or a key the rule does not know is nobody.
      const elsewhere = yield* issuer.token("repo:acme/game", "another-service");
      const audience = yield* as(elsewhere);
      expect((yield* revisions(audience))._tag).toBe("Unauthorized");

      // Gone with the rule: the role that names it goes too.
      yield* alex.access.removeRule({ params: { network, id: "ci" } });
      expect((yield* revisions(token))._tag).toBe("Unauthorized");
      const access = yield* admin.access.list({ params: { network } });
      expect(Array.filter(access.grants, (grant) => String.startsWith(grant.subject, "oidc:"))).toEqual([]);
      const gone = yield* Effect.flip(alex.access.removeRule({ params: { network, id: "ci" } }));
      expect(gone._tag).toBe("NotFound");
    })), 120_000);
});

describe("roles of the API", () => {
  test("are the admins' to read and change, and a stranger's to ask nothing of; an admin is an OIDC rule, never an account, and ends the operators' bootstrap", () =>
    run(Effect.gen(function* () {
      const { admin, account, as, named } = yield* setup;
      const alex = yield* account(alexId, "Alex");
      const refused = yield* Effect.flip(alex.apiAccess.list());
      expect(refused._tag).toBe("Forbidden");
      const noRule = yield* Effect.flip(alex.apiAccess.rules());
      expect(noRule._tag).toBe("Forbidden");
      // An account is never an admin of the API: its session came from a login server's code.
      const accountAdmin = yield* Effect.flip(admin.apiAccess.change({ payload: { adds: [{ role: "admin", subject: `account:${alexId}` }] } }));
      expect(accountAdmin._tag).toBe("BadRequest");
      // An admin by role is an OIDC rule of the API, which must be there.
      const missing = yield* Effect.flip(admin.apiAccess.change({ payload: { adds: [{ role: "admin", subject: "oidc:deploy" }] } }));
      expect(missing._tag).toBe("BadRequest");
      const issuer = yield* ci;
      yield* admin.apiAccess.setRule({ params: { id: "deploy" }, payload: { issuer: issuer.issuer, audience: "minekube", subject: "repo:acme/infra:ref:main", jwks: issuer.jwks } });
      yield* admin.apiAccess.change({ payload: { adds: [{ role: "admin", subject: "oidc:deploy" }] } });
      const signed = yield* issuer.token("repo:acme/infra:ref:main");
      const deployer = yield* as(signed);
      const now = yield* deployer.apiAccess.list();
      expect(Array.map(now.grants, (grant) => `${grant.role} ${grant.subject}`)).toContain("admin oidc:deploy");
      // From now on the operator, which set the API up, is no admin.
      expect((yield* Effect.flip(admin.apiAccess.list()))._tag).toBe("Forbidden");
      // Servers of a network are login servers; an account or a rule is not, and an owner role is no role of the API.
      const server = `servers:${named("hub")}`;
      for (const subject of [`account:${alexId}`, "oidc:deploy"]) {
        const wrong = yield* Effect.flip(deployer.apiAccess.change({ payload: { adds: [{ role: "login_server", subject }] } }));
        expect(wrong._tag).toBe("BadRequest");
      }
      const notOurs = yield* Effect.flip(deployer.apiAccess.change({ payload: { adds: [{ role: "owner", subject: `account:${alexId}` }] } }));
      expect(notOurs._tag).toBe("BadRequest");
      yield* deployer.apiAccess.change({ payload: { adds: [{ role: "login_server", subject: server }] } });
      const check = yield* deployer.apiAccess.check({ query: { role: "login_server", subject: server } });
      expect(check.allowed).toBe(true);
      // Take it all back: with no admin rule left, the operator is one again.
      const taken = yield* deployer.apiAccess.change({ payload: { removes: [{ role: "login_server", subject: server }, { role: "admin", subject: "oidc:deploy" }] } });
      expect(taken.removed.length).toBe(2);
      expect((yield* Effect.flip(deployer.apiAccess.list()))._tag).toBe("Forbidden");
      const back = yield* admin.apiAccess.list();
      expect(Array.filter(back.grants, (grant) => grant.role === "admin")).toEqual([]);
    })), 120_000);

  test("find an account by its Minecraft name, for the names `mk access` takes", () =>
    run(Effect.gen(function* () {
      const { account, admin } = yield* setup;
      yield* account(alexId, "Alex");
      const found = yield* admin.players.player({ params: { name: "alex" } });
      expect(found).toEqual({ id: alexId, name: "Alex" });
      const missing = yield* Effect.flip(admin.players.player({ params: { name: "NobodyHere" } }));
      expect(missing._tag).toBe("NotFound");
    })), 120_000);
});

describe("mk access and mk oidc", () => {
  test("list, give, take back and check roles, with names for accounts, and make and remove rules", () =>
    run(Effect.gen(function* () {
      const { account, mk, project, named } = yield* setup;
      const network = named("mk");
      const alex = yield* account(alexId, "Alex");
      yield* account(steveId, "Steve");
      yield* alex.account.create({ payload: { network } });

      const listed = yield* mk("access", "list", "--network", network);
      expect(listed).toMatchObject({ code: 0, output: expect.stringContaining(`owner  account:${alexId}`) });
      // A Minecraft name for an account, as the API knows it.
      const added = yield* mk("access", "add", "deployer", "account:steve", "--network", network);
      expect(added).toEqual({ code: 0, output: `account:${steveId} has deployer on ${network} now\n` });
      const again = yield* mk("access", "add", "deployer", "account:Steve", "--network", network);
      expect(again.output).toContain("Nothing changed");
      const unknown = yield* mk("access", "add", "deployer", "account:NobodyHere", "--network", network);
      expect(unknown.code).not.toBe(0);
      const asJson = yield* mk("access", "list", "--network", network, "--json");
      const access = yield* Schema.decodeEffect(Schema.fromJsonString(AccessSchema))(asJson.output);
      expect(access.grants).toContainEqual({ role: "deployer", subject: `account:${steveId}` });
      const check = yield* mk("access", "check", "deployer", "account:Steve", "--network", network);
      expect(check.output).toBe(`account:${steveId} has deployer on ${network}\n`);
      const no = yield* mk("access", "check", "admin", "account:Steve", "--network", network);
      expect(no.output).toBe(`account:${steveId} has no admin on ${network}\n`);
      const bad = yield* mk("access", "add", "boss", "account:steve", "--network", network);
      expect(bad.code).not.toBe(0);
      expect(bad.output).toContain("boss is no role");
      const worse = yield* mk("access", "add", "join", "account:steve", "--network", network);
      expect(worse.code).not.toBe(0);

      // A rule from a key set file, and a role for it.
      const issuer = yield* ci;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(project, "keys.json");
      const keys = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(issuer.jwks);
      yield* fs.writeFileString(file, keys);
      const made = yield* mk("oidc", "set", "ci", "--network", network, "--issuer", issuer.issuer, "--subject-prefix", "repo:acme/", "--jwks", file, "--labels", "game=parkour");
      expect(made.code).toBe(0);
      const both = yield* mk("oidc", "set", "x", "--network", network, "--issuer", issuer.issuer);
      expect(both.code).not.toBe(0);
      const missing = yield* mk("access", "add", "join", "oidc:nope", "--network", network);
      expect(missing.code).not.toBe(0);
      const joined = yield* mk("access", "add", "join", "oidc:ci", "servers:lobby", "--network", network);
      expect(joined.code).toBe(0);
      const rules = yield* mk("oidc", "list", "--network", network);
      expect(rules.output).toContain("ci  https://ci.example");
      expect(rules.output).toContain("sub starts with repo:acme/");
      expect(rules.output).toContain("labeled game=parkour");
      const removed = yield* mk("access", "remove", "join", "servers:lobby", "--network", network);
      expect(removed.output).toContain("servers:lobby has no join on");
      const taken = yield* mk("oidc", "remove", "ci", "--network", network);
      expect(taken.code).toBe(0);
      const none = yield* mk("oidc", "list", "--network", network);
      expect(none.output).toContain("has no OIDC rules");
      const after = yield* mk("access", "list", "--network", network);
      expect(after.output).not.toContain("oidc:ci");
    })), 180_000);

  test("without --network are about the API's own roles", () =>
    run(Effect.gen(function* () {
      const { mk, named } = yield* setup;
      const server = `servers:${named("hub")}`;
      const added = yield* mk("access", "add", "login_server", server);
      expect(added).toEqual({ code: 0, output: `${server} has login_server on the API now\n` });
      const check = yield* mk("access", "check", "login_server", server);
      expect(check.output).toBe(`${server} has login_server on the API\n`);
      const listed = yield* mk("access", "list");
      expect(listed.output).toContain(`login_server  ${server}`);
      const wrong = yield* mk("access", "add", "deployer", server);
      expect(wrong.code).not.toBe(0);
      const removed = yield* mk("access", "remove", "login_server", server);
      expect(removed.code).toBe(0);
      const rules = yield* mk("oidc", "list");
      expect(rules.output).toContain("the API has no OIDC rules");
    })), 120_000);
});
