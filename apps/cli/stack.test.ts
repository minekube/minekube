/**
 * What `mk deploy`, `mk plan` and `mk destroy` read of Alchemy's `--log-format json` lines, and the stable summary
 * `--json` prints of them, however its concurrent resources interleave their events; and what `mk types` and `mk add`
 * read of the stack's own source.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option, Schema } from "effect";
import { declaredSpecs } from "./stack-edit.ts";
import { counts, fold, leaf, listed, parseLine, read, type Resources, type StackEvent } from "./stack-events.ts";
import { StackSummary, summaryOf } from "./stack.ts";

// oxlint-disable-next-line effecttsgo/schema-sync -- a fixture line, built once at load from literals that always encode.
const line = (data: Record<string, unknown>, kind = "event", level = "info") => Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({ time: 1, level, kind, attributes: { fqn: "Server" }, data });

const planned = (fqn: string, resourceType: string, action: string) => line({ type: "plan.resource.completed", fqn, logicalId: leaf(fqn), resourceType, action });
const status = (fqn: string, resourceType: string, state: string) => line({ type: "apply.resource.status", fqn, id: leaf(fqn), resourceType, status: state });

const foldAll = (lines: ReadonlyArray<string>): Resources =>
  Array.reduce(lines, {} as Resources, (all, each) => Option.match(parseLine(each), { onNone: () => all, onSome: (event: StackEvent) => fold(all, event) }));

describe("Alchemy's JSON lines", () => {
  test("an event it names is an event, a log record a log, anything else is left out", () => {
    expect(read(planned("Server", "Minekube.Instance", "create"))._tag).toBe("Event");
    expect(read(line({ message: "It failed", cause: "Refused" }, "log", "error"))).toEqual({ _tag: "Log", level: "error", text: "Server: It failed (Refused)" });
    expect(read(line({ type: "plan.resource.started", fqn: "Server" }))._tag).toBe("Ignored");
    expect(read(line({ type: "some.newer.event" }))._tag).toBe("Ignored");
    expect(read("not json at all")).toEqual({ _tag: "Raw", text: "not json at all" });
  });

  test("a plan and its apply fold into one entry for each resource, the same in any order", () => {
    const lines = [
      planned("Deploy/Version", "Minekube.Version", "create"),
      planned("Server", "Minekube.Instance", "update"),
      planned("Paper", "Minekube.Paper", "noop"),
      status("Server", "Minekube.Instance", "updating"),
      status("Deploy/Version", "Minekube.Version", "creating"),
      status("Server", "Minekube.Instance", "updated"),
      line({ type: "apply.resource.note", fqn: "Server", id: "Server", message: "Host asked to replace it" }),
      status("Deploy/Version", "Minekube.Version", "created"),
    ];
    const resources = listed(foldAll(lines));
    expect(Array.map(resources, ({ id, action, status: at }) => [id, action, at])).toEqual([
      ["Deploy/Version", "create", "created"],
      ["Paper", "noop", null],
      ["Server", "update", "updated"],
    ]);
    expect(resources[2]?.notes).toEqual(["Host asked to replace it"]);
    expect(Array.map(listed(foldAll(Array.reverse(lines.slice(0, 3)))), ({ id }) => id)).toEqual(["Deploy/Version", "Paper", "Server"]);
    expect(counts(resources)).toEqual({ create: 1, noop: 1, update: 1 });
  });

  test("a plan changes something unless every resource stays as it is", () => {
    const same = summaryOf({ command: "plan", stage: "prod", resources: foldAll([planned("Paper", "Minekube.Paper", "noop")]) });
    const changed = summaryOf({ command: "plan", stage: "prod", resources: foldAll([planned("Paper", "Minekube.Paper", "noop"), planned("Server", "Minekube.Instance", "create")]) });
    expect([same.changes, changed.changes]).toEqual([false, true]);
    expect(Schema.is(StackSummary)(changed)).toBe(true);
    expect(changed).toMatchObject({ command: "plan", stage: "prod", counts: { create: 1, noop: 1 } });
  });

  test("the last part of a resource's id is the one the log shows", () => {
    expect([leaf("Deploy/Version"), leaf("Server")]).toEqual(["Version", "Server"]);
  });
});

describe("the stack's specs", () => {
  const source = `
    export default Stack("x", {}, Effect.gen(function* () {
      yield* Minekube.Instance("main", { network, spec: Paper.spec({ memoryMiB: 1024, version: "1.21.8" }) });
      yield* Minekube.Instance("other", { network, spec: Paper.spec({ memoryMiB: 1024 }) });
      yield* Minekube.Instance("calc", { network, spec: Minestom.spec({ memoryMiB: 1024, version: Config.string("V") }) });
      yield* Minekube.Instance("arena", { network, spec: Minestom.spec({ memoryMiB: 512 }) });
    }));
  `;

  test("each Paper.spec and Minestom.spec it declares, with the version its call writes as a literal", () => {
    expect(declaredSpecs(source)).toEqual([
      { platform: "paper", version: Option.some("1.21.8"), computed: false },
      { platform: "paper", version: Option.none(), computed: false },
      { platform: "minestom", version: Option.none(), computed: true },
      { platform: "minestom", version: Option.none(), computed: false },
    ]);
  });

  test("none for a source that is no stack", () => {
    expect(declaredSpecs("export default 1;")).toEqual([]);
  });
});
