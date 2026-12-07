import { decodeRecording, story } from "@minekube/velocity/testing";
import { Schemas } from "@minekube/velocity-types/schemas";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Connect, Lobby, LobbyMessage, Tell } from "./Lobby.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");

describe("Lobby rules", () => {
  // `story` ends with a check: a Command still pending when the steps end, such as one the last message issued, fails.
  test("/lobby from another server sends the player to the lobby", () => {
    story(Lobby, (s) =>
      s.send(LobbyMessage.AskedForLobby({ player: alex, from: "arena" }))
        .expectExact(Tell.make({ player: alex, text: "Sending you to the lobby." }), Connect.make({ player: alex, server: "lobby" }))
        .resolve(Tell, Component.noop)
        .resolve(Connect, LobbyMessage.Connected({ player: alex, server: "lobby", ok: true })));
  });

  test("/lobby in the lobby only says so", () => {
    story(Lobby, (s) =>
      s.send(LobbyMessage.AskedForLobby({ player: alex, from: "lobby" }))
        .expectExact(Tell.make({ player: alex, text: "You are already in the lobby." }))
        .resolve(Tell, Component.noop));
  });

  test("a kick is explained", () => {
    story(Lobby, (s) =>
      s.send(LobbyMessage.Kicked({ player: alex, from: "arena", reason: "restarting" }))
        .expectExact(Tell.make({ player: alex, text: "arena kicked you (restarting). You are back in the lobby." }))
        .resolve(Tell, Component.noop));
  });

  test("a failed connection is explained", () => {
    story(Lobby, (s) =>
      s.send(LobbyMessage.Connected({ player: alex, server: "lobby", ok: false }))
        .expectExact(Tell.make({ player: alex, text: "lobby is not reachable right now." }))
        .resolve(Tell, Component.noop));
  });
});

// Sessions recorded on the proxy, copied into recordings/proxy/, replay through today's rules.
const root = `${import.meta.dir}/..`;
const recordings = [...new Glob("recordings/proxy/*.ndjson").scanSync(root)];
describe("recorded sessions", () => {
  // When `mk dev` stops, it names the newest recording someone played: copy that one here.
  if (recordings.length === 0) test.todo("a played session in recordings/proxy/");
  for (const recording of recordings) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const log = yield* Effect.promise(() => Bun.file(`${root}/${recording}`).text());
        const frames = yield* decodeRecording(log);
        const replay = Story.fromLog(Lobby, frames);
        expect(replay.divergence).toBeUndefined();
        // A recording nobody played has no messages, and would prove nothing.
        expect(replay.replayed).toBeGreaterThan(0);
      })));
  }
});
