import type { Player, Session } from "@minekube/network/Registry";
import { Effect, String } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { dual } from "effect/Function";

// Accounts (docs/network.md, "Konten"): the rules, apart from the Durable Object that stores them, so they are
// tested in Bun. Nothing secret is stored: codes and tokens only as their SHA-256, so a copy of the storage
// signs nobody in. Every token is random and checked against the store, so a session ends the moment it is
// revoked, and the registry holds no signing key.

/** How long a login code is good for: long enough to copy it to an agent. */
export const codeLifetime = 5 * 60_000;
/** How long an access token works. */
export const accessLifetime = 60 * 60_000;
/** A session ends when no refresh came for this long. */
export const idleLifetime = 30 * 24 * 60 * 60_000;
/** And at the latest this long after the login. */
export const sessionLifetime = 90 * 24 * 60 * 60_000;
/** Refresh tokens a session remembers after using them, to notice one used twice. */
export const rememberedRotations = 20;

/** Letters and digits nobody confuses when reading or typing them. */
const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const codeLength = 10;

/** A login code: ten characters, about 50 bits, shown as `ABCDE-FGHJK`. */
export const newCode = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  let code = "";
  for (let index = 0; index < codeLength; index++) code += alphabet[yield* random.intBetween(0, alphabet.length, { halfOpen: true })];
  return `${String.slice(code, 0, 5)}-${String.slice(code, 5)}`;
});

/** A code as typed or pasted: case, spaces and dashes do not matter. */
export const normalizeCode = (code: string) => String.replace(String.toUpperCase(code), /[\s-]/gu, "");

/**
 * A token: a prefix that says what it is (so secret scanners and people recognize a leaked one) and 32 random
 * bytes.
 */
export const newToken = (prefix: "mka" | "mkr" | "mki") =>
  Effect.map(Effect.flatMap(SecureRandom.SecureRandom, (random) => random.randomBytes(32)), (bytes) => `${prefix}_${Base64Url.encode(bytes)}`);

/** What the store keeps of a code or token. */
export const digest = (secret: string) =>
  Effect.flatMap(Digest.Digest, (digests) => digests.digestHex(Digest.sha256, new TextEncoder().encode(secret)));

/** A session as stored: digests only. */
export interface Stored {
  readonly id: string;
  readonly account: Player;
  readonly device: string;
  readonly createdAt: number;
  /** The end of the session, `sessionLifetime` after the login. */
  readonly expiresAt: number;
  readonly access: string;
  readonly accessExpiresAt: number;
  readonly refresh: string;
  /** The current refresh token runs out here: `idleLifetime` after it was issued, at most `expiresAt`. */
  readonly refreshExpiresAt: number;
  /** Digests of refresh tokens already used, newest first. */
  readonly rotated: ReadonlyArray<string>;
}

/** A new token pair for `session`, issued at `now`: the stored session and what the caller gets. */
const issue = Effect.fn("Accounts.issue")(function* (session: Omit<Stored, "access" | "accessExpiresAt" | "refresh" | "refreshExpiresAt">, now: number) {
  const access = yield* newToken("mka");
  const refresh = yield* newToken("mkr");
  const stored: Stored = {
    ...session,
    access: yield* digest(access),
    accessExpiresAt: Math.min(now + accessLifetime, session.expiresAt),
    refresh: yield* digest(refresh),
    refreshExpiresAt: Math.min(now + idleLifetime, session.expiresAt),
  };
  const given: Session = { account: session.account, access, accessExpiresAt: stored.accessExpiresAt, refresh, expiresAt: session.expiresAt };
  return { stored, given };
});

/** A session for `account`, who just redeemed a login code on `device`. */
export const start = Effect.fn("Accounts.start")(function* (account: Player, device: string, now: number) {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(16);
  const id = Base64Url.encode(bytes);
  return yield* issue({ id, account, device, createdAt: now, expiresAt: now + sessionLifetime, rotated: [] }, now);
});

/** The session after its refresh token was used at `now`: the next pair, the used token remembered. */
export const rotate: {
  (now: number): (session: Stored) => ReturnType<typeof issue>;
  (session: Stored, now: number): ReturnType<typeof issue>;
} = dual(2, (session: Stored, now: number) =>
  issue({ ...session, rotated: [session.refresh, ...session.rotated].slice(0, rememberedRotations) }, now));

/** Whether a refresh token of `session` still works at `now`. */
export const refreshable: {
  (now: number): (session: Stored) => boolean;
  (session: Stored, now: number): boolean;
} = dual(2, (session: Stored, now: number) => now < session.refreshExpiresAt && now < session.expiresAt);

/** Whether the access token of `session` still works at `now`. */
export const accessible: {
  (now: number): (session: Stored) => boolean;
  (session: Stored, now: number): boolean;
} = dual(2, (session: Stored, now: number) => now < session.accessExpiresAt && now < session.expiresAt);

/** When the store should next look for what ran out: the earliest end among sessions and codes. */
export const nextExpiry = (times: ReadonlyArray<number>) => (times.length === 0 ? undefined : Math.min(...times));
