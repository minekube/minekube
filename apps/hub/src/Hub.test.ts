import { Schemas } from "@minekube/minestom-types/schemas";
import { describe, expect, test } from "bun:test";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Hub, HubMessage, IssueLoginCode, Prepare, ShowLoginCode, Tell, Welcome } from "./Hub.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };
const expiresAt = Date.UTC(2026, 11, 6, 12, 5);

/** A Story past `init`, with the world prepared. */
const started = () => Story.start(Hub, {}).expectExact(Prepare.make()).resolve(Prepare, Component.noop);

describe("Hub rules", () => {
  test("prepares the world once, when it starts", () => {
    expect(started().model).toEqual({ seen: [], loggingIn: [] });
  });

  test("welcomes every player who joins, and welcomes back who comes again", () => {
    const story = started()
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: false }))
      .resolve(Welcome, Component.noop)
      .send(HubMessage.Joined(sam))
      .expectExact(Welcome.make({ ...sam, returning: false }))
      .resolve(Welcome, Component.noop)
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: true }))
      .resolve(Welcome, Component.noop);
    expect(story.model.seen).toEqual([alex.player, sam.player]);
  });

  test("gives a player who asks a login code, asking the Minekube API once however often they click", () => {
    const story = started()
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .expectExact(IssueLoginCode.make({ player: alex.player }))
      .keepPending(IssueLoginCode)
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }))
      .expectExact(ShowLoginCode.make({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }))
      .resolve(ShowLoginCode, Component.noop);
    expect(story.model.loggingIn).toEqual([]);
  });

  test("tells a player when there is no code, and lets them ask again", () => {
    started()
      .send(HubMessage.LoginRequested({ player: sam.player }))
      .expectExact(IssueLoginCode.make({ player: sam.player }))
      .resolve(IssueLoginCode, HubMessage.LoginFailed({ player: sam.player, reason: "the Minekube API is unreachable" }))
      .expectExact(Tell.make({ player: sam.player, text: "No login code right now: the Minekube API is unreachable" }))
      .resolve(Tell, Component.noop)
      .send(HubMessage.LoginRequested({ player: sam.player }))
      .expectExact(IssueLoginCode.make({ player: sam.player }));
  });
});
