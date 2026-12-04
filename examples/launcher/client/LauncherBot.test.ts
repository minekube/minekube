import { describe, expect, test } from "bun:test";
import { Story } from "effect/ui/testing";
import { BotMessage, ClickSign, FindSign, LauncherBot, WalkTo } from "./LauncherBot.ts";

const sign = { x: 2, y: -60, z: 0 };

describe("LauncherBot rules", () => {
  test("finds the sign, walks to it, clicks it, and keeps the rise", () => {
    const story = Story.start(LauncherBot, {})
      .expectExact(FindSign.make())
      .resolve(FindSign, BotMessage.FoundSign({ sign }))
      .expectExact(WalkTo.make({ sign }))
      .resolve(WalkTo, BotMessage.Arrived())
      .expectExact(ClickSign.make({ sign }))
      .resolve(ClickSign, BotMessage.Launched({ rise: 13.6 }));
    expect(story.model).toEqual({ sign, rise: 13.6 });
  });
});
