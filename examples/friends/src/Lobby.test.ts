import { describe, expect, test } from "bun:test";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { PlayerId } from "./FriendsApi.ts";
import { AddFriend, Announce, Leave, ListFriends, Lobby, LobbyMessage, Tell } from "./Lobby.ts";

const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { name: "Sam", online: { server: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d", stage: "arena" } };

const joined = () =>
  Story.start(Lobby, {})
    .send(LobbyMessage.Joined(alex))
    .expectExact(Announce.make(alex));

describe("Lobby rules", () => {
  test("tells the backend who joins and leaves", () => {
    const story = joined()
      .resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [] }))
      .send(LobbyMessage.Left({ player: alex.player }))
      .expectExact(Leave.make({ player: alex.player }))
      .resolve(Leave, Component.noop);
    expect(story.model.here).toBe(0);
  });

  test("shows a player who joins their friends online, and nothing when none are", () => {
    joined()
      .resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [sam] }))
      .expectExact(Tell.make({ player: alex.player, lines: ["Friends online:", "Sam, online in arena"] }));
    const quiet = joined().resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [] }));
    expect(quiet.model.here).toBe(1);
  });

  test("adds a friend and lists them", () => {
    joined()
      .resolve(Announce, LobbyMessage.Greeted({ player: alex.player, friends: [] }))
      .send(LobbyMessage.AddRequested({ player: alex.player, name: "Sam" }))
      .expectExact(AddFriend.make({ player: alex.player, name: "Sam" }))
      .resolve(AddFriend, LobbyMessage.Added({ player: alex.player, friend: { name: "Sam" } }))
      .expectExact(Tell.make({ player: alex.player, lines: ["Sam is your friend now.", "Sam, offline"] }))
      .resolve(Tell, Component.noop)
      .send(LobbyMessage.ListRequested({ player: alex.player }))
      .expectExact(ListFriends.make({ player: alex.player }))
      .resolve(ListFriends, LobbyMessage.Listed({ player: alex.player, friends: [] }))
      .expectExact(Tell.make({ player: alex.player, lines: ["No friends yet: /friend add <name>"] }));
  });

  test("tells a player what went wrong", () => {
    joined()
      .resolve(Announce, LobbyMessage.Failed({ player: alex.player, reason: "the backend is unreachable" }))
      .expectExact(Tell.make({ player: alex.player, lines: ["Friends: the backend is unreachable"] }));
  });
});
