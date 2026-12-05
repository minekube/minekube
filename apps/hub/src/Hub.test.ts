import { Schemas } from "@minekube/paper/schemas";
import { describe, expect, test } from "bun:test";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Hub, HubMessage, Prepare, Welcome } from "./Hub.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("b2fd8387-c4d5-3f70-bdad-86ce5faea46a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };

/** A Story past `init`, with the world prepared. */
const started = () => Story.start(Hub, {}).expectExact(Prepare.make()).resolve(Prepare, Component.noop);

describe("Hub rules", () => {
  test("prepares the world once, when it starts", () => {
    expect(started().model).toEqual({ welcomed: 0 });
  });

  test("welcomes every player who joins, new or returning", () => {
    const story = started()
      .send(HubMessage.Joined({ ...alex, returning: false }))
      .expectExact(Welcome.make({ ...alex, returning: false }))
      .resolve(Welcome, Component.noop)
      .send(HubMessage.Joined({ ...sam, returning: true }))
      .expectExact(Welcome.make({ ...sam, returning: true }))
      .resolve(Welcome, Component.noop);
    expect(story.model.welcomed).toBe(2);
  });
});
