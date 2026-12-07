import { Schemas } from "@minekube/minestom-types/schemas";
import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Greet, Hub, HubMessage, IssueLoginCode, LookUpDomain, LookUpNetworks, Prepare, Tell, Transfer, Welcome } from "./Hub.ts";
import * as Board from "./kit/Board.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };
const now = Date.UTC(2026, 11, 6, 12, 0);
const expiresAt = now + 5 * 60_000;

/** A Story past `init`, with the world prepared and the clock at `now`. */
const started = () => Story.start(Hub, {}).expectExact(Prepare.make(), LookUpDomain.make()).resolve(LookUpDomain, Component.noop).resolve(Prepare, HubMessage.Present({ players: [] })).send(HubMessage.Ticked({ now }));

/** The API's answer for a player who never logged in to mk. */
const unlinked = (who: typeof alex) => HubMessage.NetworksFound({ player: who.player, linked: false, networks: [], truncated: false });

/** `story` with `who` arrived, welcomed for the first time, not logged in to mk. */
const joined = <S extends ReturnType<typeof started>>(story: S, who: typeof alex) =>
  story
    .send(HubMessage.Joined(who))
    .expectExact(Welcome.make({ ...who, returning: false }), LookUpNetworks.make({ player: who.player }))
    .resolve(Welcome, Component.noop)
    .resolve(LookUpNetworks, unlinked(who));

/** Alex with a code, and its dialog open. */
const withCode = () =>
  started()
    .send(HubMessage.LoginRequested({ player: alex.player }))
    .expectExact(IssueLoginCode.make({ player: alex.player }))
    .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }));

describe("Hub rules", () => {
  test("prepares the world and asks the Minekube API for its domain, once, when it starts", () => {
    const model = Story.start(Hub, {}).expectExact(Prepare.make(), LookUpDomain.make()).resolve(LookUpDomain, Component.noop).resolve(Prepare, HubMessage.Present({ players: [] })).model;
    expect(model.seen).toEqual([]);
    expect(model.online).toEqual([]);
    expect(model.open).toEqual([]);
  });

  test("knows who is still in the hub when a deploy swaps it in, without welcoming them again", () => {
    const story = Story.start(Hub, {})
      .expectExact(Prepare.make(), LookUpDomain.make()).resolve(LookUpDomain, Component.noop)
      .resolve(Prepare, HubMessage.Present({ players: [alex, sam] }))
      // Neither was greeted with their networks yet: the hub asks for each once.
      .expectExact(LookUpNetworks.make({ player: alex.player }), LookUpNetworks.make({ player: sam.player }))
      .resolve(LookUpNetworks, unlinked(alex))
      .resolve(LookUpNetworks, unlinked(sam));
    expect(story.model.online).toEqual([alex, sam]);
    expect(story.model.board.to[3]).toBe("ARRIVED SAM             ");
    story
      .send(HubMessage.Left({ player: alex.player }))
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: true }), LookUpNetworks.make({ player: alex.player }));
  });

  test("welcomes every player who joins, and welcomes back who comes again", () => {
    const story = joined(started(), alex)
      .send(HubMessage.Joined(sam))
      .expectExact(Welcome.make({ ...sam, returning: false }), LookUpNetworks.make({ player: sam.player }))
      .resolve(Welcome, Component.noop)
      .resolve(LookUpNetworks, unlinked(sam))
      .send(HubMessage.Left({ player: alex.player }))
      .send(HubMessage.Joined(alex))
      .expectExact(Welcome.make({ ...alex, returning: true }), LookUpNetworks.make({ player: alex.player }))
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
      // Meanwhile the hub asked whether they logged in to mk with it.
      .resolve(LookUpNetworks, unlinked(alex))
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

  const alpha = { name: "alpha", deployed: true, address: { host: "alpha.g.minekube.net", port: 25565 } };
  const beta = { name: "beta", deployed: false, address: { host: "beta.g.minekube.net", port: 25565 } };
  const found = (who: typeof alex, networks: ReadonlyArray<typeof alpha>, truncated = false) =>
    HubMessage.NetworksFound({ player: who.player, linked: true, networks, truncated });

  test("asks whether a player with a code logged in to mk, after 2 s, then every 5 s, and greets them with their networks once they did", () => {
    const waiting = joined(started(), alex)
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .expectExact(IssueLoginCode.make({ player: alex.player }))
      .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }));
    expect(waiting.model.linking).toEqual([{ player: alex.player, at: now + 2_000 }]);
    // Not before it is due, and once each time it is.
    const asked = waiting
      .send(HubMessage.Ticked({ now: now + 1_000 }))
      .expectNone()
      .send(HubMessage.Ticked({ now: now + 2_000 }))
      .expectExact(LookUpNetworks.make({ player: alex.player }))
      .resolve(LookUpNetworks, unlinked(alex))
      .send(HubMessage.Ticked({ now: now + 3_000 }))
      .expectNone()
      .send(HubMessage.Ticked({ now: now + 7_000 }))
      .expectExact(LookUpNetworks.make({ player: alex.player }));
    const linked = asked.resolve(LookUpNetworks, found(alex, [alpha, beta]));
    linked.expectExact(Greet.make({ ...alex, networks: [alpha, beta], truncated: false, login: true }));
    expect(linked.model.linking).toEqual([]);
    // Their networks in place of the code.
    expect(linked.model.open).toEqual([{ player: alex.player, dialog: "networks", times: 2 }]);
    linked.resolve(Greet, Component.noop).send(HubMessage.Ticked({ now: now + 20_000 })).expectNone();
  });

  test("asks for a player once at a time: a poll that falls due while the API has not answered waits for the next", () => {
    const slow = joined(started(), alex)
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }))
      .send(HubMessage.Ticked({ now: now + 2_000 }))
      .expectExact(LookUpNetworks.make({ player: alex.player }))
      .keepPending(LookUpNetworks)
      .send(HubMessage.Ticked({ now: now + 7_000 }))
      .send(HubMessage.NetworksRequested({ player: alex.player }));
    expect(slow.model.looking).toEqual([alex.player]);
    slow.expectExact(LookUpNetworks.make({ player: alex.player }));
    const answered = slow.resolve(LookUpNetworks, unlinked(alex));
    expect(answered.model.looking).toEqual([]);
  });

  test("stops asking when the code runs out or the player leaves", () => {
    const waiting = withCode();
    waiting.send(HubMessage.Ticked({ now: expiresAt + 1 })).send(HubMessage.Ticked({ now: expiresAt + 10_000 })).expectNone();
    const left = waiting.send(HubMessage.Left({ player: alex.player }));
    expect(left.model.linking).toEqual([]);
    left.send(HubMessage.Ticked({ now: now + 2_000 })).expectNone();
  });

  test("greets a player who logged in to mk before when they join, without opening anything", () => {
    const story = started()
      .send(HubMessage.Joined(alex))
      .resolve(Welcome, Component.noop)
      .resolve(LookUpNetworks, found(alex, [alpha], true))
      .expectExact(Greet.make({ ...alex, networks: [alpha], truncated: true, login: false }));
    expect(story.model.open).toEqual([]);
    // A new code for another device asks nothing: they are logged in.
    const coded = story
      .resolve(Greet, Component.noop)
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }));
    expect(coded.model.linking).toEqual([]);
  });

  test("shows a player their networks when they ask, asks the API again only for an answer older than 5 s, and joins one with something deployed", () => {
    const known = joined(started(), alex).send(HubMessage.Ticked({ now: now + 6_000 }));
    const asked = known.send(HubMessage.NetworksRequested({ player: alex.player })).expectExact(LookUpNetworks.make({ player: alex.player }));
    expect(asked.model.open).toEqual([{ player: alex.player, dialog: "networks", times: 1 }]);
    const shown = asked
      .resolve(LookUpNetworks, found(alex, [alpha, beta]))
      .resolve(Greet, Component.noop)
      // Asked again and again: the answer of a moment ago, shown anew, and no request.
      .send(HubMessage.NetworksRequested({ player: alex.player }))
      .send(HubMessage.NetworksRequested({ player: alex.player }))
      .expectNone();
    expect(shown.model.open).toEqual([{ player: alex.player, dialog: "networks", times: 3 }]);
    const joining = shown
      .send(HubMessage.JoinRequested({ player: alex.player, network: "beta" }))
      .expectExact(Tell.make({ player: alex.player, text: "Nothing is deployed to beta yet: run mk deploy in its project" }))
      .resolve(Tell, Component.noop)
      // `/join` of a network that is not theirs, as anyone may type it: no transfer.
      .send(HubMessage.JoinRequested({ player: alex.player, network: "gamma" }))
      .expectExact(Tell.make({ player: alex.player, text: "gamma is not one of your networks" }))
      .resolve(Tell, Component.noop)
      .send(HubMessage.JoinRequested({ player: alex.player, network: "alpha" }))
      .expectExact(Transfer.make({ player: alex.player, network: "alpha", address: alpha.address }));
    expect(joining.model.open).toEqual([]);
  });

  test("asks for the networks of a player it knows nothing of yet when they join one, and says to try again", () => {
    const asked = started()
      .send(HubMessage.JoinRequested({ player: sam.player, network: "alpha" }))
      .expectExact(Tell.make({ player: sam.player, text: "Looking up your networks: try again in a moment" }), LookUpNetworks.make({ player: sam.player }));
    expect(asked.model.looking).toEqual([sam.player]);
  });

  test("after a deploy, asks for everyone's networks, so a click on one in the chat joins it, without greeting anyone again", () => {
    const story = Story.start(Hub, {})
      .expectExact(Prepare.make(), LookUpDomain.make()).resolve(LookUpDomain, Component.noop)
      .resolve(Prepare, HubMessage.Present({ players: [{ ...alex, greeted: true }] }))
      .expectExact(LookUpNetworks.make({ player: alex.player }))
      .keepPending(LookUpNetworks)
      .send(HubMessage.Ticked({ now }))
      // Clicked before the API answered: asked for already, so not again.
      .send(HubMessage.JoinRequested({ player: alex.player, network: "alpha" }))
      .expectExact(LookUpNetworks.make({ player: alex.player }), Tell.make({ player: alex.player, text: "Looking up your networks: try again in a moment" }))
      .resolve(Tell, Component.noop);
    expect(story.model.looking).toEqual([alex.player]);
    story
      .resolve(LookUpNetworks, found(alex, [alpha]))
      .expectNone()
      .send(HubMessage.JoinRequested({ player: alex.player, network: "alpha" }))
      .expectExact(Transfer.make({ player: alex.player, network: "alpha", address: alpha.address }));
  });

  test("stops asking about a code once the API says the player is linked, greeted already or not", () => {
    const coded = Story.start(Hub, {})
      .expectExact(Prepare.make(), LookUpDomain.make()).resolve(LookUpDomain, Component.noop)
      .resolve(Prepare, HubMessage.Present({ players: [{ ...alex, greeted: true }] }))
      .resolve(LookUpNetworks, HubMessage.NetworksUnknown({ player: alex.player, reason: "the Minekube API did not answer" }))
      .send(HubMessage.Ticked({ now }))
      .send(HubMessage.LoginRequested({ player: alex.player }))
      .resolve(IssueLoginCode, HubMessage.LoginIssued({ player: alex.player, code: "ABCDE-FGHJK", expiresAt }));
    expect(coded.model.linking).toEqual([{ player: alex.player, at: now + 2_000 }]);
    const linked = coded
      .send(HubMessage.Ticked({ now: now + 2_000 }))
      .expectExact(LookUpNetworks.make({ player: alex.player }))
      .resolve(LookUpNetworks, found(alex, [alpha]))
      .expectNone();
    expect(linked.model.linking).toEqual([]);
    linked.send(HubMessage.Ticked({ now: now + 7_000 })).expectNone();
  });

  test("forgets a lookup of a player who left, so it asks again when they come back", () => {
    const left = started()
      .send(HubMessage.Joined(alex))
      .resolve(Welcome, Component.noop)
      .expectExact(LookUpNetworks.make({ player: alex.player }))
      .keepPending(LookUpNetworks)
      .send(HubMessage.Left({ player: alex.player }));
    expect(left.model.looking).toEqual([]);
  });

  test("says why it shows no networks when the API does not answer, and keeps what it knew", () => {
    const failed = started()
      .send(HubMessage.Joined(sam))
      .resolve(Welcome, Component.noop)
      .resolve(LookUpNetworks, HubMessage.NetworksUnknown({ player: sam.player, reason: "the Minekube API did not answer" }))
      .send(HubMessage.NetworksRequested({ player: sam.player }))
      .resolve(LookUpNetworks, HubMessage.NetworksUnknown({ player: sam.player, reason: "the Minekube API did not answer" }));
    expect(failed.model.where).toEqual([{ player: sam.player, places: { _tag: "Unknown", reason: "the Minekube API did not answer" } }]);
    const kept = joined(started(), sam)
      .send(HubMessage.Ticked({ now: now + 6_000 }))
      .send(HubMessage.NetworksRequested({ player: sam.player }))
      .resolve(LookUpNetworks, HubMessage.NetworksUnknown({ player: sam.player, reason: "the Minekube API did not answer" }));
    expect(kept.model.where).toEqual([{ player: sam.player, places: { _tag: "Known", linked: false, networks: [], truncated: false, at: now } }]);
    const gone = kept.send(HubMessage.Left({ player: sam.player }));
    expect(gone.model.where).toEqual([]);
  });

  test("after a deploy, asks again for who held a code, and greets once who was not greeted and logged in meanwhile", () => {
    const story = Story.start(Hub, {})
      .expectExact(Prepare.make(), LookUpDomain.make()).resolve(LookUpDomain, Component.noop)
      .resolve(Prepare, HubMessage.Present({ players: [{ ...alex, code: { code: "ABCDE-FGHJK", expiresAt } }, { ...sam, greeted: true }] }))
      // Both are asked for at once; Alex, who was not greeted, again while the code holds, and Sam is not greeted
      // again.
      .expectExact(LookUpNetworks.make({ player: alex.player }), LookUpNetworks.make({ player: sam.player }))
      .resolve(LookUpNetworks, unlinked(alex))
      .resolve(LookUpNetworks, found(sam, [alpha]))
      .expectNone()
      .send(HubMessage.Ticked({ now }));
    expect(story.model.codes).toEqual([{ player: alex.player, code: "ABCDE-FGHJK", expiresAt }]);
    expect(story.model.greeted).toEqual([sam.player]);
    const linked = story
      .expectExact(LookUpNetworks.make({ player: alex.player }))
      .resolve(LookUpNetworks, found(alex, [alpha]))
      .expectExact(Greet.make({ ...alex, networks: [alpha], truncated: false, login: true }));
    expect(linked.model.linking).toEqual([]);
  });

  test("turns the board to the clock and to who arrived, one flap at a time", () => {
    const story = joined(started(), alex);
    expect(Board.turning(story.model.board)).toBe(true);
    expect(story.model.board.to[0]).toContain("12:00 UTC");
    expect(story.model.board.to[3]).toBe("ARRIVED ALEX            ");
    const turned = Array.reduce(Array.range(1, Board.duration(story.model.board.from, story.model.board.to)), story, (at) => at.send(HubMessage.Flapped()));
    expect(Board.turning(turned.model.board)).toBe(false);
    expect(Board.rows(turned.model.board)).toEqual(turned.model.board.to);
  });
});
