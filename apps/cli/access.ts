/**
 * Who may do what on a network, and on the API itself, as the Minekube API keeps it (`@minekube/network/Access`): the
 * roles `mk access` gives and takes back, and the OIDC rules `mk oidc` makes, which let a token of an issuer (a CI job, a
 * cluster's service account) hold a role. These commands call the API and nothing else; a stack declares the same
 * with `Minekube.Access` and `Minekube.Oidc`. A subject is written `account:<Minecraft name or id>`, `oidc:<rule id>` or
 * `servers:<network>`. Without `--network` a command is about the API's own roles (`admin`, `login_server`).
 */
import * as Access from "@minekube/network/Access";
import { Array, Console, Effect, FileSystem, Option, Record, Schema, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { apiFlag, asOwner, labelsOf, managerClient, networkFlag } from "./minekube-api.ts";
import { refused } from "@minekube/alchemy/Manager";
import { jsonFlag, printJson } from "./output.ts";

class InvalidAccess extends Schema.TaggedError<InvalidAccess, { readonly brand: unique symbol }>()("InvalidAccess", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The network a command is about, or none for the API itself. */
const scopeFlag = networkFlag.pipe(
  Flag.optional,
  Flag.withDescription("The network's name. Without it, the API's own roles: admin and login_server, which only the API's admins change."),
);

const roleArgument = Argument.String("role").pipe(
  Argument.withDescription(
    "owner (everything, and who may name owners), admin (access, OIDC rules, invites; an owner is one), deployer (publish and deploy, routes; an admin is one), " +
      "allocator (ensure, set and delete managed instances; an admin is one), join (who may bring a server in), uses (a host the network runs its instances on, given to host:<host>), or for the API admin and login_server.",
  ),
);

const subjectsArgument = Argument.String("subject").pipe(
  Argument.variadic({ min: 1 }),
  Argument.withDescription("account:<Minecraft name or id>, oidc:<rule id> (a rule of mk oidc), servers:<network> (that network's servers) or host:<host> (a host a network uses)."),
);

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The role as the API takes it, read here so a typo fails before the API is asked. */
const roleOf = (role: string) =>
  Schema.decodeUnknownEffect(Access.Role)(role).pipe(
    Effect.mapError(() => InvalidAccess.make({ reason: `${role} is no role: ${Array.join(Access.Role.literals, ", ")}` })),
  );

/** A subject as the API takes it: a Minecraft name of an account becomes its id, through the API. */
const subjectOf = (api: string, text: string) =>
  Effect.gen(function* () {
    const colon = String.indexOf(":")(text);
    if (Option.isNone(colon)) return yield* InvalidAccess.make({ reason: `${text} is no subject: account:<name or id>, oidc:<rule id>, servers:<network> or host:<host>` });
    const kind = String.slice(0, colon.value)(text);
    const rest = String.slice(colon.value + 1)(text);
    if (kind === "account" && !uuid.test(rest)) {
      const client = yield* managerClient(api);
      const player = yield* refused(client.players.player({ params: { name: rest } }));
      return `account:${player.id}` as const;
    }
    return yield* Schema.decodeEffect(Access.AccessSubject)(text).pipe(
      Effect.mapError(() => InvalidAccess.make({ reason: `${text} is no subject: account:<name or id>, oidc:<rule id> or servers:<network>` })),
    );
  });

const describe = (network: Option.Option<string>) => Option.match(network, { onNone: () => "the API", onSome: (name) => name });

const listAccess = Command.make("list", { network: scopeFlag, json: jsonFlag, api: apiFlag }, ({ network, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const access = yield* refused(Option.isSome(network) ? client.access.list({ params: { network: network.value } }) : client.apiAccess.list());
    if (json) return yield* printJson(Access.Access)(access);
    if (access.grants.length === 0) return yield* Console.log(`${describe(network)} gives no role to anyone but what the API's operators have`);
    const width = Array.reduce(access.grants, 0, (most, grant) => Math.max(most, grant.role.length));
    for (const grant of access.grants) yield* Console.log(`${String.padEnd(grant.role, width)}  ${grant.subject}`);
    yield* Console.log(`${access.grants.length} of at most ${access.max} roles`);
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List who has which role"),
  Command.withDescription(`List the roles of a network, or of the API without --network: each role and who has it. An owner has admin, and an admin deployer and allocator, without a line of their own.\n\n${asOwner}`),
);

const addAccess = Command.make("add", { role: roleArgument, subjects: subjectsArgument, network: scopeFlag, json: jsonFlag, api: apiFlag }, ({ role, subjects, network, json, api }) =>
  Effect.gen(function* () {
    const named = yield* roleOf(role);
    const grants = yield* Effect.forEach(subjects, (subject) => Effect.map(subjectOf(api, subject), (resolved) => ({ role: named, subject: resolved })), { concurrency: 1 });
    const client = yield* managerClient(api);
    const changed = yield* refused(
      Option.isSome(network)
        ? client.access.change({ params: { network: network.value }, payload: { adds: grants } })
        : client.apiAccess.change({ payload: { adds: grants } }),
    );
    if (json) return yield* printJson(Access.AccessChanged)(changed);
    for (const grant of changed.added) yield* Console.log(`${grant.subject} has ${grant.role} on ${describe(network)} now`);
    if (changed.added.length === 0) yield* Console.log(`Nothing changed: ${describe(network)} gave ${named} to ${Array.join(subjects, ", ")} already`);
  })
).pipe(
  Command.withShortDescription("Give a role"),
  Command.withDescription(`Give a role to accounts, OIDC rules or networks' servers. Giving a role they have changes nothing. Only an owner names owners; an admin names everyone else.\n\n${asOwner}`),
  Command.withExamples([
    { command: "mk access add admin account:Alex --network play", description: "Alex may manage play's access, rules and invites" },
    { command: "mk access add deployer oidc:ci --network play", description: "A token an OIDC rule named ci covers deploys to play" },
    { command: "mk access add join servers:lobby --network play", description: "Servers of lobby may join play with a token of their own network" },
  ]),
);

const removeAccess = Command.make("remove", { role: roleArgument, subjects: subjectsArgument, network: scopeFlag, json: jsonFlag, api: apiFlag }, ({ role, subjects, network, json, api }) =>
  Effect.gen(function* () {
    const named = yield* roleOf(role);
    const grants = yield* Effect.forEach(subjects, (subject) => Effect.map(subjectOf(api, subject), (resolved) => ({ role: named, subject: resolved })), { concurrency: 1 });
    const client = yield* managerClient(api);
    const changed = yield* refused(
      Option.isSome(network)
        ? client.access.change({ params: { network: network.value }, payload: { removes: grants } })
        : client.apiAccess.change({ payload: { removes: grants } }),
    );
    if (json) return yield* printJson(Access.AccessChanged)(changed);
    for (const grant of changed.removed) {
      yield* Console.log(`${grant.subject} has no ${grant.role} on ${describe(network)} any more${grant.role === "join" ? ", and the servers it let in are out" : ""}`);
    }
    if (changed.removed.length === 0) yield* Console.log(`Nothing changed: ${describe(network)} gave ${named} to ${Array.join(subjects, ", ")} not at all`);
  })
).pipe(
  Command.withAlias("rm"),
  Command.withShortDescription("Take a role back"),
  Command.withDescription(
    "Take a role back from accounts, OIDC rules or networks' servers. A network keeps at least one owner. Taking back a join takes out the servers it let in.\n\n" + asOwner,
  ),
);

const checkAccess = Command.make("check", {
  role: Argument.String("role").pipe(Argument.withDescription("The role to ask about.")),
  subject: Argument.String("subject").pipe(Argument.withDescription("account:<name or id>, oidc:<rule id> or servers:<network>.")),
  network: scopeFlag,
  json: jsonFlag,
  api: apiFlag,
}, ({ role, subject, network, json, api }) =>
  Effect.gen(function* () {
    const named = yield* roleOf(role);
    const resolved = yield* subjectOf(api, subject);
    const client = yield* managerClient(api);
    const checked = yield* refused(
      Option.isSome(network)
        ? client.access.check({ params: { network: network.value }, query: { role: named, subject: resolved } })
        : client.apiAccess.check({ query: { role: named, subject: resolved } }),
    );
    if (json) return yield* printJson(Access.AccessChecked)(checked);
    yield* Console.log(checked.allowed ? `${resolved} has ${named} on ${describe(network)}` : `${resolved} has no ${named} on ${describe(network)}`);
  })
).pipe(
  Command.withShortDescription("Ask whether a subject has a role"),
  Command.withDescription(`Whether a subject has a role, counting what implies it (an owner has admin). To see why a deploy was refused.\n\n${asOwner}`),
);

export const accessCommand = Command.make("access").pipe(
  Command.withShortDescription("Who may do what on a network"),
  Command.withDescription(
    "The roles of a network (owner, admin, deployer, allocator, join) and of the API (admin, login_server): which accounts, OIDC rules and other networks' servers have them. " +
      "A stack declares the same with Minekube.Access.",
  ),
  Command.withSubcommands([listAccess, addAccess, removeAccess, checkAccess]),
);

const ruleArgument = Argument.String("id").pipe(Argument.withDescription("The rule's id: lowercase letters, digits and -, at most 32 characters."));

/** The rule id as the API takes it. */
const ruleIdOf = (id: string) =>
  Schema.decodeEffect(Access.RuleId)(id).pipe(
    Effect.mapError(() => InvalidAccess.make({ reason: `${id} is no rule id: lowercase letters, digits and -, at most 32 characters` })),
  );

const setRule = Command.make("set", {
  id: ruleArgument,
  network: scopeFlag,
  issuer: Flag.String("issuer").pipe(Flag.withDescription("The token issuer, exactly as its tokens' iss claim says.")),
  audience: Flag.String("audience").pipe(Flag.withDefault(Access.defaultAudience), Flag.withDescription("The audience the tokens are made for (aud claim).")),
  subject: Flag.String("subject").pipe(Flag.optional, Flag.withDescription("The subject the rule covers (sub claim), exactly.")),
  subjectPrefix: Flag.String("subject-prefix").pipe(Flag.optional, Flag.withDescription("Cover every subject that starts with this, like system:serviceaccount:games:.")),
  jwks: Flag.File("jwks").pipe(
    Flag.optional,
    Flag.withDescription("The issuer's public key set as a file, for an issuer the API cannot reach. Otherwise it reads it through the issuer's OpenID discovery."),
  ),
  labels: Flag.String("labels").pipe(
    Flag.optional,
    Flag.withDescription("Labels the registry gives each server a join of this rule lets in, over its own: game=parkour,mode=solo."),
  ),
  api: apiFlag,
}, ({ id, network, issuer, audience, subject, subjectPrefix, jwks, labels, api }) =>
  Effect.gen(function* () {
    const named = yield* ruleIdOf(id);
    if (Option.isSome(subject) === Option.isSome(subjectPrefix)) return yield* InvalidAccess.make({ reason: "Name the tokens the rule covers with --subject or --subject-prefix, one of them" });
    const fs = yield* FileSystem.FileSystem;
    const keys = Option.isSome(jwks)
      ? { jwks: yield* fs.readFileString(jwks.value).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Access.Jwks)))) }
      : {};
    const given = yield* labelsOf(labels);
    const same = { issuer, audience, ...keys, ...given };
    const rule = Option.isSome(subject) ? { ...same, subject: subject.value } : { ...same, subjectPrefix: Option.getOrElse(subjectPrefix, () => "") };
    const client = yield* managerClient(api);
    yield* refused(
      Option.isSome(network)
        ? client.access.setRule({ params: { network: network.value, id: named }, payload: rule })
        : client.apiAccess.setRule({ params: { id: named }, payload: rule }),
    );
    yield* Console.log(
      `${describe(network)} has the OIDC rule ${named}: a token of ${issuer} for ${audience} whose subject ${Option.isSome(subject) ? "is" : "starts with"} ${Option.isSome(subject) ? subject.value : Option.getOrElse(subjectPrefix, () => "")}. ` +
        `Give it a role: mk access add <role> oidc:${named}${Option.isSome(network) ? ` --network ${network.value}` : ""}`,
    );
  })
).pipe(
  Command.withShortDescription("Make an OIDC rule"),
  Command.withDescription(
    "Make or replace an OIDC rule: which tokens of an issuer (a CI job, a cluster's service account) it covers. A role given to oidc:<id> is held by whoever shows such a token, for that one request, so no static token exists. " +
      `A rule that covers other tokens than before lets go the servers it let in.\n\n${asOwner}`,
  ),
  Command.withExamples([
    {
      command: "mk oidc set ci --network play --issuer $ISSUER --subject repo:acme/play",
      description: "A GitHub repository's workflows ($ISSUER is https://token.actions.githubusercontent.com)",
    },
    { command: "mk oidc set k8s --network play --issuer $ISSUER --subject-prefix system:", description: "A cluster's service accounts ($ISSUER is the cluster's issuer URL)" },
  ]),
);

const removeRule = Command.make("remove", { id: ruleArgument, network: scopeFlag, api: apiFlag }, ({ id, network, api }) =>
  Effect.gen(function* () {
    const named = yield* ruleIdOf(id);
    const client = yield* managerClient(api);
    yield* refused(Option.isSome(network) ? client.access.removeRule({ params: { network: network.value, id: named } }) : client.apiAccess.removeRule({ params: { id: named } }));
    yield* Console.log(`${describe(network)} has no OIDC rule ${named} any more: the roles that named it are gone, and the servers it let in are out`);
  })
).pipe(
  Command.withAlias("rm"),
  Command.withShortDescription("Remove an OIDC rule"),
  Command.withDescription(`Remove an OIDC rule, every role that names it and the servers it let in.\n\n${asOwner}`),
);

const listRules = Command.make("list", { network: scopeFlag, json: jsonFlag, api: apiFlag }, ({ network, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const rules = yield* refused(Option.isSome(network) ? client.access.rules({ params: { network: network.value } }) : client.apiAccess.rules());
    if (json) return yield* printJson(Schema.Array(Access.OidcRuleEntry))(rules);
    if (rules.length === 0) return yield* Console.log(`${describe(network)} has no OIDC rules`);
    for (const { id, rule } of rules) {
      const keys = rule.jwks === undefined ? "keys by discovery" : `${rule.jwks.keys.length === 1 ? "1 key" : `${rule.jwks.keys.length} keys`} given`;
      const covers = "subject" in rule ? `sub is ${rule.subject}` : `sub starts with ${rule.subjectPrefix}`;
      const labels = rule.labels === undefined ? "" : `, labeled ${Array.join(Array.map(Record.toEntries(rule.labels), ([key, value]) => `${key}=${value}`), ",")}`;
      yield* Console.log(`${id}  ${rule.issuer}  aud=${rule.audience ?? Access.defaultAudience}  ${covers}  (${keys}${labels})`);
    }
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List OIDC rules"),
  Command.withDescription(`List the OIDC rules of a network, or of the API without --network.\n\n${asOwner}`),
);

export const oidcCommand = Command.make("oidc").pipe(
  Command.withShortDescription("Let tokens of an issuer hold a role"),
  Command.withDescription(
    "The OIDC rules of a network, or of the API: which tokens of an issuer (OpenID Connect) a role may be given to, without a static token (mk access add <role> oidc:<id>). " +
      "A stack declares the same with Minekube.Oidc.",
  ),
  Command.withSubcommands([setRule, removeRule, listRules]),
);
