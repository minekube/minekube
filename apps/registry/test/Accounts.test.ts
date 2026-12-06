import { describe, expect, it } from "bun:test";
import { Array, Effect, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import * as Accounts from "../src/Accounts.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SecureRandom.SecureRandom | Digest.Digest>) =>
  Effect.runPromise(effect.pipe(Effect.provide([SecureRandom.layerWebCrypto, Digest.layerWebCrypto])));

const alex = { id: "b2fd8387-c4d5-3f70-bdad-86ce5faea46a", name: "Alex" };
const now = Date.UTC(2026, 11, 5);

describe("login codes", () => {
  it("are ten unambiguous characters in two groups", () =>
    run(Effect.gen(function* () {
      const codes = yield* Effect.all(Array.makeBy(50, () => Accounts.newCode), { concurrency: 1 });
      for (const code of codes) expect(code).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/u);
      expect(new Set(codes).size).toBe(codes.length);
    })));

  it("match however they are typed", () => {
    expect(Accounts.normalizeCode(" abcde-fghjk ")).toBe("ABCDEFGHJK");
    expect(Accounts.normalizeCode("ABCDE FGHJK")).toBe("ABCDEFGHJK");
  });
});

describe("sessions", () => {
  it("store only digests of the tokens they give out", () =>
    run(Effect.gen(function* () {
      const { stored, given } = yield* Accounts.start(alex, "mk on a laptop", now);
      expect(given.access).toStartWith("mka_");
      expect(given.refresh).toStartWith("mkr_");
      const access = yield* Accounts.digest(given.access);
      const refresh = yield* Accounts.digest(given.refresh);
      expect(stored.access).toBe(access);
      expect(stored.refresh).toBe(refresh);
      const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(stored);
      expect(json).not.toContain(given.access);
      expect(json).not.toContain(given.refresh);
    })));

  it("give access for an hour and last until 30 days without a refresh", () =>
    run(Effect.gen(function* () {
      const { stored, given } = yield* Accounts.start(alex, "mk", now);
      expect(given.accessExpiresAt).toBe(now + Accounts.accessLifetime);
      expect(given.expiresAt).toBe(now + Accounts.sessionLifetime);
      expect(Accounts.accessible(stored, now + Accounts.accessLifetime - 1)).toBe(true);
      expect(Accounts.accessible(stored, now + Accounts.accessLifetime)).toBe(false);
      expect(Accounts.refreshable(stored, now + Accounts.idleLifetime - 1)).toBe(true);
      expect(Accounts.refreshable(stored, now + Accounts.idleLifetime)).toBe(false);
    })));

  it("rotate both tokens and remember the used refresh token", () =>
    run(Effect.gen(function* () {
      const first = yield* Accounts.start(alex, "mk", now);
      const later = now + Accounts.accessLifetime;
      const second = yield* Accounts.rotate(first.stored, later);
      expect(second.stored.id).toBe(first.stored.id);
      expect(second.given.refresh).not.toBe(first.given.refresh);
      expect(second.stored.rotated).toEqual([first.stored.refresh]);
      expect(second.stored.refreshExpiresAt).toBe(later + Accounts.idleLifetime);
    })));

  it("never outlast the login, however often they refresh", () =>
    run(Effect.gen(function* () {
      let session = (yield* Accounts.start(alex, "mk", now)).stored;
      const end = now + Accounts.sessionLifetime;
      for (const at of [now + Accounts.idleLifetime - 1, end - Accounts.idleLifetime / 2, end - 1]) {
        session = (yield* Accounts.rotate(session, at)).stored;
      }
      expect(session.refreshExpiresAt).toBe(end);
      expect(session.accessExpiresAt).toBe(end);
      expect(Accounts.refreshable(session, end)).toBe(false);
    })));

  it("remember a bounded number of used refresh tokens", () =>
    run(Effect.gen(function* () {
      let session = (yield* Accounts.start(alex, "mk", now)).stored;
      for (let index = 0; index < Accounts.rememberedRotations + 5; index++) session = (yield* Accounts.rotate(session, now + index)).stored;
      expect(session.rotated).toHaveLength(Accounts.rememberedRotations);
    })));
});
