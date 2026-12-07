import { decodeRecording, story } from "@minekube/paper/testing";
import { Schemas } from "@minekube/paper-types/schemas";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Greet, Launch, Launcher, LauncherMessage, PlaceSign } from "./Launcher.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };

/** Past `init`, whose sign placement is done. */
const started = (s: Story.Steps<typeof Launcher>) => s.expectExact(PlaceSign.make()).resolve(PlaceSign, Component.noop);

describe("Launcher rules", () => {
  test("greets a player who joins", () => {
    story(Launcher, (s) =>
      started(s).send(LauncherMessage.Joined(alex)).expectExact(Greet.make({ player: alex.player })).resolve(Greet, Component.noop));
  });

  test("counts launches per player", () => {
    const end = story(Launcher, (s) =>
      started(s)
        .send(LauncherMessage.ClickedSign(alex))
        .expectExact(Launch.make({ player: alex.player, count: 1 }))
        .resolve(Launch, Component.noop)
        .send(LauncherMessage.ClickedSign(sam))
        .expectExact(Launch.make({ player: sam.player, count: 1 }))
        .resolve(Launch, Component.noop)
        .send(LauncherMessage.ClickedSign(alex))
        .expectExact(Launch.make({ player: alex.player, count: 2 }))
        .resolve(Launch, Component.noop));
    expect(end.model.launches).toEqual({ [alex.player]: 2, [sam.player]: 1 });
  });

  test("every click adds exactly one launch, in any order", () => {
    Story.explore(Launcher, {}, {
      messages: [LauncherMessage.ClickedSign(alex), LauncherMessage.ClickedSign(sam), LauncherMessage.Joined(alex)],
      transition: ({ before, after, message }) => {
        for (const { player } of [alex, sam]) {
          const clicked = message._tag === "ClickedSign" && message.player === player ? 1 : 0;
          expect(after.launches[player] ?? 0).toBe((before.launches[player] ?? 0) + clicked);
        }
      },
      depth: 4,
    });
  });
});

const root = `${import.meta.dir}/..`;
const recordings = [...new Glob("recordings/*.ndjson").scanSync(root)];
const frames = (recording: string) =>
  Effect.promise(() => Bun.file(`${root}/${recording}`).text()).pipe(Effect.flatMap((text) => decodeRecording(text)));

describe("recorded sessions replay through today's rules", () => {
  test("there is at least one recording", () => expect(recordings.length).toBeGreaterThan(0));

  for (const recording of recordings) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const log = yield* frames(recording);
        const replay = Story.fromLog(Launcher, log);
        expect(replay.divergence).toBeUndefined();
        expect(replay.replayed).toBeGreaterThan(0);
      })));
  }

  test("a changed rule shows up as a divergence", () => {
    // The same component, except that a click counts twice.
    const Changed = Component.define({
      name: "Launcher",
      model: Schema.Struct({ launches: Schema.Record(PlayerId, Schema.Int) }),
      message: LauncherMessage,
    }).logic({
      init: ($) => $.set({ launches: {} }).run(PlaceSign.make()),
      update: {
        Joined: ($, { player }) => $.run(Greet.make({ player })),
        ClickedSign: ($, { player }) => {
          const count = ($.model.launches[player] ?? 0) + 2;
          return $.evolve({ launches: { ...$.model.launches, [player]: count } }).run(Launch.make({ player, count }));
        },
      },
    });
    return Effect.runPromise(Effect.gen(function* () {
      const log = yield* frames(recordings[0]);
      const replay = Story.fromLog(Changed, log);
      expect(replay.divergence?.message).toMatchObject({ _tag: "ClickedSign" });
    }));
  });
});
