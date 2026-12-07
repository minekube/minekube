/**
 * Java writes `\r\n` on Windows: in `server.properties` the `\r` must not end up in a value (the RCON password that
 * `mk server exec` sends), a line `mk` changes keeps the file's endings, and a log line has no `\r` at its end.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path, type Scope, Stream } from "effect";
import { readProperties, setLine } from "./server.ts";
import { lines } from "./tail.ts";

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

describe("server.properties written on Windows", () => {
  test("values without the \\r", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-crlf-" });
      yield* fs.writeFileString(path.join(directory, "server.properties"), "#Minecraft server properties\r\nenable-rcon=true\r\nrcon.password=secret\r\nrcon.port=25575\r\n");
      const settings = yield* readProperties(directory);
      expect(settings.get("rcon.password")).toBe("secret");
      expect(settings.get("rcon.port")).toBe("25575");
    })));

  test("a line set or added in the file's line endings", () => {
    expect(setLine("server-port=1\r\nmotd=x\r\n", "server-port=", "2")).toBe("server-port=2\r\nmotd=x\r\n");
    expect(setLine("motd=x\r\n", "server-ip=", "127.0.0.1")).toBe("motd=x\r\nserver-ip=127.0.0.1\r\n");
    expect(setLine("motd=x\n", "server-ip=", "127.0.0.1")).toBe("motd=x\nserver-ip=127.0.0.1\n");
  });
});

describe("a log written on Windows", () => {
  test("lines without the \\r", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-crlf-" });
      const file = path.join(directory, "latest.log");
      yield* fs.writeFileString(file, "[12:00:00 INFO]: Done (1.2s)!\r\n[12:00:01 INFO]: Steve joined the game\r\n");
      const read = yield* lines(file).pipe(Stream.take(2), Stream.runCollect);
      expect(read).toEqual(["[12:00:00 INFO]: Done (1.2s)!", "[12:00:01 INFO]: Steve joined the game"]);
    })));
});
