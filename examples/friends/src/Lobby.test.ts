import { describe, expect, test } from "bun:test";
import { Component } from "effect/ui";
import { story } from "@minekube/paper/testing";
import type { Story } from "effect/ui/testing";
import { PlayerId } from "./FriendsApi.ts";
import { AddFriend, Announce, Leave, ListFriends, Lobby, LobbyMessage, Tell } from "./Lobby.ts";

const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { name: "Sam", online: { server: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d", stage: "arena" } };

/** Alex joined, and the backend was told. */
const joined = (s: Story.Steps<typeof Lobby>) =>
  s.send(LobbyMessage.Joined(alex))
    .expectExact(Announce.make(alex));

describe("Lobby rules", () => {
  test("tells the backend who joins and leaves", () => {
    const end = story(Lobby, (s) =>
      joined(s)
        .resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [] }))
        .send(LobbyMessage.Left({ player: alex.player }))
        .expectExact(Leave.make({ player: alex.player }))
        .resolve(Leave, Component.noop));
    expect(end.model.here).toBe(0);
  });

  test("shows a player who joins their friends online, and nothing when none are", () => {
    story(Lobby, (s) =>
      joined(s)
        .resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [sam] }))
        .expectExact(Tell.make({ player: alex.player, lines: ["Friends online:", "Sam, online in arena"] }))
        .resolve(Tell, Component.noop));
    const quiet = story(Lobby, (s) => joined(s).resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [] })));
    expect(quiet.model.here).toBe(1);
  });

  test("adds a friend and lists them", () => {
    story(Lobby, (s) =>
      joined(s)
        .resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [] }))
        .send(LobbyMessage.AddRequested({ player: alex.player, name: "Sam" }))
        .expectExact(AddFriend.make({ player: alex.player, name: "Sam" }))
        .resolve(AddFriend, LobbyMessage.Added({ player: alex.player, friend: { name: "Sam" } }))
        .expectExact(Tell.make({ player: alex.player, lines: ["Sam is your friend now.", "Sam, offline"] }))
        .resolve(Tell, Component.noop)
        .send(LobbyMessage.ListRequested({ player: alex.player }))
        .expectExact(ListFriends.make({ player: alex.player }))
        .resolve(ListFriends, LobbyMessage.Listed({ player: alex.player, friends: [] }))
        .expectExact(Tell.make({ player: alex.player, lines: ["No friends yet: /friend add <name>"] }))
        .resolve(Tell, Component.noop));
  });

  test("tells a player what went wrong", () => {
    story(Lobby, (s) =>
      joined(s)
        .resolve(Announce, LobbyMessage.Failed({ player: alex.player, reason: "the backend is unreachable" }))
        .expectExact(Tell.make({ player: alex.player, lines: ["Friends: the backend is unreachable"] }))
        .resolve(Tell, Component.noop));
  });
});
