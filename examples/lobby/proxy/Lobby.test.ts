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
const sam = PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af");

describe("Lobby rules", () => {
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

  test("a failed connection is explained", () => {
    story(Lobby, (s) =>
      s.send(LobbyMessage.Connected({ player: alex, server: "lobby", ok: false }))
        .expectExact(Tell.make({ player: alex, text: "lobby is not reachable right now." }))
        .resolve(Tell, Component.noop));
  });

  test("kicks are counted per player and explained", () => {
    const end = story(Lobby, (s) =>
      s.send(LobbyMessage.Kicked({ player: alex, from: "arena", reason: "restarting" }))
        .expectExact(Tell.make({ player: alex, text: "arena kicked you (restarting). You are back in the lobby." }))
        .resolve(Tell, Component.noop)
        .send(LobbyMessage.Kicked({ player: sam, from: "arena", reason: "afk" }))
        .resolve(Tell, Component.noop)
        .send(LobbyMessage.Kicked({ player: alex, from: "arena", reason: "afk" }))
        .resolve(Tell, Component.noop));
    expect(end.model.kicks).toEqual({ [alex]: 2, [sam]: 1 });
  });

  test("every kick counts exactly once, in any order", () => {
    Story.explore(Lobby, {}, {
      messages: [
        LobbyMessage.Kicked({ player: alex, from: "arena", reason: "afk" }),
        LobbyMessage.Kicked({ player: sam, from: "arena", reason: "afk" }),
        LobbyMessage.AskedForLobby({ player: alex, from: "arena" }),
      ],
      transition: ({ before, after, message }) => {
        for (const player of [alex, sam]) {
          const kicked = message._tag === "Kicked" && message.player === player ? 1 : 0;
          expect(after.kicks[player] ?? 0).toBe((before.kicks[player] ?? 0) + kicked);
        }
      },
      commands: [[Connect, { success: ({ player, server }) => [LobbyMessage.Connected({ player, server, ok: true })] }]],
      depth: 4,
    });
  });
});

const root = `${import.meta.dir}/..`;
const recordings = [...new Glob("recordings/*.ndjson").scanSync(root)];

describe("recorded sessions replay through today's rules", () => {
  test("there is at least one recording", () => expect(recordings.length).toBeGreaterThan(0));

  for (const recording of recordings) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const text = yield* Effect.promise(() => Bun.file(`${root}/${recording}`).text());
        const frames = yield* decodeRecording(text);
        const replay = Story.fromLog(Lobby, frames);
        expect(replay.divergence).toBeUndefined();
        expect(replay.replayed).toBeGreaterThan(0);
      })));
  }
});
