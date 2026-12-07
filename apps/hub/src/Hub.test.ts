import { Schemas } from "@minekube/minestom-types/schemas";
import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Hub, HubMessage, IssueLoginCode, Prepare, Tell, Welcome } from "./Hub.ts";
import * as Board from "./kit/Board.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };
const now = Date.UTC(2026, 11, 6, 12, 0);
const expiresAt = now + 5 * 60_000;

/** A Story past `init`, with the world prepared and the clock at `now`. */
const started = () => Story.start(Hub, {}).expectExact(Prepare.make()).resolve(Prepare, HubMessage.Present({ players: [] })).send(HubMessage.Ticked({ now }));

/** Alex with a code, and its dialog open. */
const withCode = () =>
  started()
    .send(HubMessage.LoginRequested({ player: alex.player }))
    .expectExact(IssueLoginCode.make({ player: alex.player }))
    .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }));

describe("Hub rules", () => {
  test("prepares the world once, when it starts", () => {
    const model = Story.start(Hub, {}).expectExact(Prepare.make()).resolve(Prepare, HubMessage.Present({ players: [] })).model;
    expect(model.seen).toEqual([]);
    expect(model.online).toEqual([]);
    expect(model.open).toEqual([]);
  });

  test("knows who is still in the hub when a deploy swaps it in, without welcoming them again", () => {
    const story = Story.start(Hub, {}).expectExact(Prepare.make()).resolve(Prepare, HubMessage.Present({ players: [alex, sam] }));
    expect(story.model.online).toEqual([alex, sam]);
    expect(story.model.board.to[3]).toBe("ARRIVED SAM             ");
    story
      .send(HubMessage.Left({ player: alex.player }))
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: true }));
  });

  test("welcomes every player who joins, and welcomes back who comes again", () => {
    const story = started()
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: false }))
      .resolve(Welcome, Component.noop)
      .send(HubMessage.Joined(sam))
      .expectExact(Welcome.make({ ...sam, returning: false }))
      .resolve(Welcome, Component.noop)
      .send(HubMessage.Left({ player: alex.player }))
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: true }))
      .resolve(Welcome, Component.noop);
    expect(story.model.seen).toEqual([alex.player, sam.player]);
    // The tab list's players, in the order they arrived this time.
    expect(story.model.online).toEqual([sam, alex]);
  });

  test("gives a player who asks a login code in a dialog, asking the Minekube API once however often they click", () => {
    const story = started()
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .expectExact(IssueLoginCode.make({ player: alex.player }))
      .keepPending(IssueLoginCode)
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }));
    expect(story.model.loggingIn).toEqual([]);
    expect(story.model.codes).toEqual([{ player: alex.player, code: "ABCDE-FGHJK", expiresAt }]);
    expect(story.model.open).toEqual([{ player: alex.player, dialog: "login", times: 1 }]);
  });

  test("shows the code a player holds again rather than asking for another, until it is about to run out", () => {
    const again = withCode()
      .send(HubMessage.DialogClosed({ player: alex.player }))
      .send(HubMessage.LoginRequested({ player: alex.player }));
    // No IssueLoginCode: the same code, in the dialog again.
    expect(again.model.open).toEqual([{ player: alex.player, dialog: "login", times: 1 }]);
    // Closed with Escape, which the hub never hears of: asking again counts up, so the view shows it anew.
    const escaped = withCode().send(HubMessage.LoginRequested({ player: alex.player }));
    expect(escaped.model.open).toEqual([{ player: alex.player, dialog: "login", times: 2 }]);
    again
      .send(HubMessage.Ticked({ now: expiresAt - 10_000 }))
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .expectExact(IssueLoginCode.make({ player: alex.player }));
  });

  test("forgets a code once it ran out", () => {
    const story = withCode().send(HubMessage.Ticked({ now: expiresAt + 1 }));
    expect(story.model.codes).toEqual([]);
  });

  test("asks for a new code in place of the one a player holds, and shows it in the dialog they have open", () => {
    const story = withCode()
      .send(HubMessage.NewCodeRequested({ player: alex.player }))
      .expectExact(IssueLoginCode.make({ player: alex.player }));
    expect(story.model.codes).toEqual([]);
    const renewed = story.resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "KLMNP-QRSTV", expiresAt }));
    expect(renewed.model.codes).toEqual([{ player: alex.player, code: "KLMNP-QRSTV", expiresAt }]);
    expect(renewed.model.open).toEqual([{ player: alex.player, dialog: "login", times: 1 }]);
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

  test("opens /help for the player who asks, in place of what they had open, and closes it when they are done or leave", () => {
    const helped = withCode().send(HubMessage.HelpRequested({ player: alex.player })).send(HubMessage.HelpRequested({ player: sam.player }));
    expect(helped.model.open).toEqual([{ player: alex.player, dialog: "help", times: 2 }, { player: sam.player, dialog: "help", times: 1 }]);
    const done = helped.send(HubMessage.DialogClosed({ player: alex.player })).send(HubMessage.Left({ player: sam.player }));
    expect(done.model.open).toEqual([]);
  });

  test("turns the board to the clock and to who arrived, one flap at a time", () => {
    const story = started()
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: false }))
      .resolve(Welcome, Component.noop);
    expect(Board.turning(story.model.board)).toBe(true);
    expect(story.model.board.to[0]).toContain("12:00 UTC");
    expect(story.model.board.to[3]).toBe("ARRIVED ALEX            ");
    const turned = Array.reduce(Array.range(1, Board.duration(story.model.board.from, story.model.board.to)), story, (at) => at.send(HubMessage.Flapped()));
    expect(Board.turning(turned.model.board)).toBe(false);
    expect(Board.rows(turned.model.board)).toEqual(turned.model.board.to);
  });
});
