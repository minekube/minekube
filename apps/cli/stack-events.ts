/**
 * What Alchemy tells of a run of the project's stack, as typed events: its `--log-format json` lines, one JSON object
 * each, whose `data` holds the event (`plan.*` as it plans, `apply.*` as it changes each resource). `mk plan`,
 * `mk deploy` and `mk destroy` fold them into a stable summary for `--json`, and `mk dev` shows them as the resources of
 * its session. Only the events `mk` reads are named; every other line (a log record, an event of a newer Alchemy) is
 * left out, which is what a stable summary needs.
 */
import { Array, Option, Order, Record, Schema, String } from "effect";

/** What Alchemy decides for a resource in a plan. */
export const Action = Schema.Literals(["create", "update", "adopted", "replace", "delete", "orphaned", "noop"]);
export type Action = typeof Action.Type;

/** Where a resource is as Alchemy applies the plan: waiting, being changed, or changed. */
export const Status = Schema.Literals([
  "pending",
  "creating",
  "created",
  "updating",
  "updated",
  "adopting",
  "adopted",
  "replacing",
  "replaced",
  "deleting",
  "deleted",
  "orphaning",
  "orphaned",
  "failed",
]);
export type Status = typeof Status.Type;

/** The phases of planning, in order. */
const Phase = Schema.Literals(["importing-module", "resolving-services", "loading-state", "computing-plan", "plan-ready"]);

const PlanPhase = Schema.Struct({ type: Schema.Literal("plan.phase"), phase: Phase });

/** The planner decided one resource. */
const PlanResource = Schema.Struct({
  type: Schema.Literal("plan.resource.completed"),
  fqn: Schema.String,
  logicalId: Schema.String,
  resourceType: Schema.String,
  action: Action,
});

/** A resource changed state as the plan applies. */
const ApplyStatus = Schema.Struct({
  type: Schema.Literal("apply.resource.status"),
  fqn: Schema.String,
  id: Schema.String,
  resourceType: Schema.String,
  status: Status,
});

/** A provider said something about a resource as it changed it. */
const ApplyNote = Schema.Struct({
  type: Schema.Literal("apply.resource.note"),
  fqn: Schema.String,
  id: Schema.String,
  message: Schema.String,
});

export const StackEvent = Schema.Union([PlanPhase, PlanResource, ApplyStatus, ApplyNote]);
export type StackEvent = typeof StackEvent.Type;

const decodeEvent = Schema.decodeUnknownOption(StackEvent);

/** One line of Alchemy's JSON log: a record of `kind` `event` or `log`, whose `data` holds what happened. */
const OutputRecord = Schema.Struct({
  kind: Schema.String,
  level: Schema.String,
  attributes: Schema.optionalKey(Schema.Struct({ fqn: Schema.optionalKey(Schema.String) })),
  data: Schema.Unknown,
});

/** What a log record says: its message, and the cause if it has one. */
const Message = Schema.Struct({ message: Schema.String, cause: Schema.optionalKey(Schema.NullOr(Schema.String)) });

const decodeRecord = Schema.decodeOption(Schema.fromJsonString(OutputRecord));
const decodeMessage = Schema.decodeUnknownOption(Message);

/** What one line of Alchemy's output is: an event `mk` reads, a log record, a record it does not read, or no record at all. */
export type Line =
  | { readonly _tag: "Event"; readonly event: StackEvent }
  | { readonly _tag: "Log"; readonly level: "info" | "warn" | "error"; readonly text: string }
  | { readonly _tag: "Ignored" }
  | { readonly _tag: "Raw"; readonly text: string };

const levelOf = (level: string): "info" | "warn" | "error" =>
  level === "error" || level === "fatal" ? "error" : level === "warn" || level === "warning" ? "warn" : "info";

/** The line, read: only the events `mk` names are events, so a stable summary stays the same as Alchemy adds others. */
export const read = (line: string): Line =>
  Option.match(decodeRecord(line), {
    onNone: (): Line => ({ _tag: "Raw", text: line }),
    onSome: (record): Line => {
      const event = decodeEvent(record.data);
      if (Option.isSome(event)) return { _tag: "Event", event: event.value };
      if (record.kind !== "log") return { _tag: "Ignored" };
      return Option.match(decodeMessage(record.data), {
        onNone: (): Line => ({ _tag: "Ignored" }),
        onSome: ({ message, cause }): Line => {
          const fqn = record.attributes?.fqn;
          const said = `${fqn === undefined ? "" : `${fqn}: `}${message}${cause === undefined || cause === null ? "" : ` (${cause})`}`;
          return { _tag: "Log", level: levelOf(record.level), text: said };
        },
      });
    },
  });

/** The event on one line of Alchemy's JSON log, if it holds one `mk` reads. */
export const parseLine = (line: string): Option.Option<StackEvent> => {
  const parsed = read(line);
  return parsed._tag === "Event" ? Option.some(parsed.event) : Option.none();
};

/** A resource of the stack: what it is and what happens to it. */
export const StackResource = Schema.Struct({
  /** Its name in the stack, with its parents: `Deploy/Version`. */
  id: Schema.String,
  type: Schema.String,
  /** What the plan does to it. */
  action: Schema.NullOr(Action),
  /** Where applying the plan left it, the last it said; none for a plan that was not applied. */
  status: Schema.NullOr(Status),
  /** What its provider said about it, in order. */
  notes: Schema.Array(Schema.String),
});
export type StackResource = typeof StackResource.Type;

/** The stack's resources, folded from the events of a run, by id. */
export type Resources = Record<string, StackResource>;

const resource = (before: StackResource | undefined, id: string, type: string): StackResource =>
  before ?? { id, type, action: null, status: null, notes: [] };

/** `resources` with `event` taken in. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a reducer: Stream.runFold calls it with the state and the event.
export const fold = (resources: Resources, event: StackEvent): Resources => {
  switch (event.type) {
    case "plan.resource.completed":
      return { ...resources, [event.fqn]: { ...resource(resources[event.fqn], event.fqn, event.resourceType), action: event.action } };
    case "apply.resource.status":
      return { ...resources, [event.fqn]: { ...resource(resources[event.fqn], event.fqn, event.resourceType), status: event.status } };
    case "apply.resource.note": {
      const before = resource(resources[event.fqn], event.fqn, "");
      return { ...resources, [event.fqn]: { ...before, notes: [...before.notes, event.message] } };
    }
    case "plan.phase":
      return resources;
  }
};

/** The resources by id, so a summary is the same however Alchemy's concurrent resources interleave their events. */
export const listed = (resources: Resources): ReadonlyArray<StackResource> =>
  Array.sort(Record.values(resources), Order.mapInput(Order.String, (each: StackResource) => each.id));

/** How many resources each action has, for the actions any has. */
export const counts = (resources: ReadonlyArray<StackResource>): Record.ReadonlyRecord<string, number> =>
  Array.reduce(resources, Record.empty<string, number>(), (all, each) => (each.action === null ? all : { ...all, [each.action]: (all[each.action] ?? 0) + 1 }));

/** Whether the plan changes anything: some resource is not left as it is. */
export const changes = (resources: ReadonlyArray<StackResource>) => Array.some(resources, ({ action }) => action !== null && action !== "noop");

/** `a/b/c` as its last part, which the log shows. */
export const leaf = (id: string) => Option.getOrElse(Array.last(String.split(id, "/")), () => id);
