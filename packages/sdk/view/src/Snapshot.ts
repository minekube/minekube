import { Effect, Record, Schema } from "effect";

/**
 * What a viewer who joins a world stream late needs, kept from the frames so far: the last
 * `Hello`, every `States` and `Models` since, the current version of every section, the light, fog
 * and shades merged from every `Look`, the last `View` and `Tick`, every entity there is now
 * as one `Entities`, the weather with its last columns, and the names of particle sprites.
 * `lines()` replays it as frames of the stream, so a viewer who reads them and then the live frames
 * sees what one who read from the start does. Works on the lines as they travel, reading only what
 * it must of each.
 */
export interface Snapshot {
  /** Takes the next line of the stream; fails when it is not a line of one. */
  readonly add: (line: string) => Effect.Effect<void, Schema.SchemaError>;
  /** The stream so far, condensed. */
  readonly lines: Effect.Effect<ReadonlyArray<string>, Schema.SchemaError>;
}

type Group = Record<string, unknown>;

/** A JSON object's other fields, kept as they are. */
const Rest = Schema.Record(Schema.String, Schema.Unknown);
/** A line of the stream, as far as a snapshot reads it. */
const Line = Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({
  _tag: Schema.String,
  x: Schema.optionalKey(Schema.Finite),
  y: Schema.optionalKey(Schema.Finite),
  z: Schema.optionalKey(Schema.Finite),
  change: Schema.optionalKey(Schema.Record(Schema.String, Rest)),
  time: Schema.optionalKey(Schema.Finite),
  entities: Schema.optionalKey(Schema.Array(Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Rest]))),
  removed: Schema.optionalKey(Schema.Array(Schema.String)),
  columns: Schema.optionalKey(Schema.String),
  sprites: Schema.optionalKey(Schema.Array(Schema.String)),
}), [Rest]));
const decodeLine = Schema.decodeEffect(Line);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const make = (): Snapshot => {
  let hello: string | undefined;
  let states: Array<string> = [];
  let models: Array<string> = [];
  const sections = new Map<string, string>();
  const entities = new Map<string, unknown>();
  let entitiesTime = 0;
  let look: Record<string, Group> = {};
  let view: string | undefined;
  let tick: string | undefined;
  let animations: string | undefined;
  let animate: string | undefined;
  let weather: Record<string, unknown> | undefined;
  let particleSprites: Array<string> = [];

  const add = (line: string) => Effect.map(decodeLine(line), (frame) => {
    switch (frame._tag) {
      case "Hello":
        hello = line;
        states = [];
        models = [];
        sections.clear();
        entities.clear();
        look = {};
        view = undefined;
        tick = undefined;
        animations = undefined;
        animate = undefined;
        weather = undefined;
        particleSprites = [];
        return;
      case "States":
        states.push(line);
        return;
      case "Models":
        models.push(line);
        return;
      case "Entities":
        for (const entity of frame.entities ?? []) entities.set(entity.id, entity);
        for (const id of frame.removed ?? []) entities.delete(id);
        entitiesTime = frame.time ?? entitiesTime;
        return;
      case "Section":
        sections.set(`${frame.x},${frame.y},${frame.z}`, line);
        return;
      case "Unload":
        sections.delete(`${frame.x},${frame.y},${frame.z}`);
        return;
      case "Look":
        for (const [group, fields] of Record.toEntries(frame.change ?? {})) look[group] = { ...look[group], ...fields };
        return;
      case "View":
        view = line;
        return;
      case "Tick":
        tick = line;
        return;
      case "Animations":
        animations = line;
        return;
      case "Animate":
        animate = line;
        return;
      case "Weather":
        weather = { ...weather, ...frame };
        return;
      case "Particles":
        // Particles last a moment; the names of their sprites are numbered for the whole stream.
        particleSprites.push(...(frame.sprites ?? []));
        return;
    }
  });

  const lines = Effect.gen(function* () {
    if (hello === undefined) return [];
    const lookLine = Record.isEmptyRecord(look) ? undefined : yield* encodeJson({ _tag: "Look", change: look });
    const entitiesLine = entities.size === 0 ? undefined : yield* encodeJson({ _tag: "Entities", time: entitiesTime, entities: [...entities.values()], removed: [] });
    const weatherLine = weather === undefined ? undefined : yield* encodeJson(weather);
    const particlesLine = particleSprites.length === 0 ? undefined : yield* encodeJson({ _tag: "Particles", time: 0, eye: [0, 0, 0], sprites: particleSprites, particles: "" });
    return [
      hello,
      ...states,
      ...models,
      ...sections.values(),
      ...(lookLine === undefined ? [] : [lookLine]),
      ...(view === undefined ? [] : [view]),
      ...(entitiesLine === undefined ? [] : [entitiesLine]),
      ...(tick === undefined ? [] : [tick]),
      ...(animations === undefined ? [] : [animations]),
      ...(animate === undefined ? [] : [animate]),
      ...(weatherLine === undefined ? [] : [weatherLine]),
      ...(particlesLine === undefined ? [] : [particlesLine]),
    ];
  });

  return { add, lines };
};

/** Most bytes in one WebSocket message: Cloudflare takes up to 1 MiB. */
export const messageBytes = 512 * 1024;

/** `lines` as newline-terminated messages of at most `messageBytes`, each holding whole lines. */
export const messages = (lines: Iterable<string>): Array<string> => {
  const out: Array<string> = [];
  let message = "";
  for (const line of lines) {
    if (message.length > 0 && message.length + line.length + 1 > messageBytes) {
      out.push(message);
      message = "";
    }
    message += `${line}\n`;
  }
  if (message.length > 0) out.push(message);
  return out;
};
