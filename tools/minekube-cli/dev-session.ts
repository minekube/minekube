/**
 * What the full-screen view of a `mk dev` session drives: the actions its keys start, how it asks the session to stop,
 * and the table of keys that its footer and its command palette read. The session itself is a `Stream` of `DevEvent`s (`dev-events.ts`); a view only reads it.
 */
import type { Effect, Option, Stream } from "effect";
import type { DevEvent, Session } from "./dev-events.ts";

/**
 * How a view stops the session: `request` asks it to stop all it started, each part telling as it goes, and the
 * stream ends once it has; `force` (a second Ctrl-C) kills the servers it started at once and says what that may lose.
 */
export interface Stopping<R> {
  readonly request: Effect.Effect<void>;
  readonly force: Effect.Effect<string, never, R>;
}

/** What a view shows the moment the session is asked to stop. */
export const stoppingLine = "Stopping… (press Ctrl-C again to force)";

/** Something a key starts: its events go to the view, until they end or the view closes. */
export interface Action<R> {
  readonly key: string;
  /** What the view says when it starts. */
  readonly starting: string;
  readonly run: (session: Option.Option<Session>) => Stream.Stream<DevEvent, never, R>;
}

/** A key of `mk dev`: what it does, in a word for the footer and a line for the palette, and the command that does the same. */
export interface Key {
  readonly key: string;
  /** As the footer shows it. */
  readonly label: string;
  /** As the command palette lists it. */
  readonly title: string;
  /** The `mk` command that does the same, which a coding agent runs. */
  readonly command?: string;
  /** Where the footer is too narrow for all keys, those with the lowest `keep` go first. */
  readonly keep: number;
}

/** Every key of the full-screen view, in the order the footer shows them. */
export const keys: ReadonlyArray<Key> = [
  { key: "c", label: "client", title: "Start a Minecraft client that joins", command: "mk client", keep: 9 },
  { key: "r", label: "reload", title: "Reload: start the newest build fresh, the instances restart", keep: 3 },
  { key: "p", label: "profile", title: "Profile the dev server for 15 seconds: where the JS and the JVM spend their time", command: "mk profile run", keep: 0 },
  { key: "d", label: "deploy", title: "Deploy the project to its target", command: "mk deploy", keep: 8 },
  { key: "v", label: "versions", title: "Versions of the target, and roll back", command: "mk versions list", keep: 1 },
  { key: "/", label: "console", title: "Send a command to a server's console", command: "mk server exec", keep: 7 },
  { key: "←→", label: "log", title: "Show the log of another source", keep: 6 },
  { key: "f", label: "find", title: "Find in the log", keep: 2 },
  { key: "!", label: "errors", title: "Only errors and warnings in the log, or every line again", keep: 0 },
  { key: "t", label: "devtools", title: "Open the devtools in the browser", keep: 5 },
  { key: "e", label: "editor", title: "Open the project in the editor (E picks another)", keep: 4 },
  { key: "y", label: "copy", title: "Copy the join address", keep: 0 },
  { key: "o", label: "docs", title: "Open the docs of local development", keep: 0 },
  { key: "?", label: "keys", title: "All keys and commands", keep: 10 },
  { key: "x", label: "quit", title: "Stop what mk dev started, and quit", keep: 11 },
];
