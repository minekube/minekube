import { decodeRecording } from "@minekube/velocity/testing";
import { Schemas } from "@minekube/velocity-types/schemas";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";
import { Connect, Lobby, LobbyMessage, Tell } from "./Lobby.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");

describe("Lobby rules", () => {
  test("/lobby from another server sends the player to the lobby", () => {
    Story.start(Lobby, {})
      .send(LobbyMessage.AskedForLobby({ player: alex, from: "arena" }))
      .expectExact(Tell.make({ player: alex, text: "Sending you to the lobby." }), Connect.make({ player: alex, server: "lobby" }));
  });

  test("/lobby in the lobby only says so", () => {
    Story.start(Lobby, {})
      .send(LobbyMessage.AskedForLobby({ player: alex, from: "lobby" }))
      .expectExact(Tell.make({ player: alex, text: "You are already in the lobby." }));
  });

  test("a kick is explained", () => {
    Story.start(Lobby, {})
      .send(LobbyMessage.Kicked({ player: alex, from: "arena", reason: "restarting" }))
      .expectExact(Tell.make({ player: alex, text: "arena kicked you (restarting). You are back in the lobby." }));
  });

  test("a failed connection is explained", () => {
    Story.start(Lobby, {})
      .send(LobbyMessage.Connected({ player: alex, server: "lobby", ok: false }))
      .expectExact(Tell.make({ player: alex, text: "lobby is not reachable right now." }));
  });
});

// Sessions recorded on the proxy, copied into recordings/proxy/, replay through today's rules.
const root = `${import.meta.dir}/..`;
describe("recorded sessions", () => {
  for (const recording of new Glob("recordings/proxy/*.ndjson").scanSync(root)) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const log = yield* Effect.promise(() => Bun.file(`${root}/${recording}`).text());
        const frames = yield* decodeRecording(log);
        const replay = Story.fromLog(Lobby, frames);
        expect(replay.divergence).toBeUndefined();
      })));
  }
});
