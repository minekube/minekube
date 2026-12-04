import { Effect, Schema, Stream } from "effect";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlFiles } from "effect/ui/html";
import { PortableRecording } from "../../games-demo/src/recording-format";
import "./replay.css";

const Rate = Schema.Literals([0.5, 1, 2, 4]);
const Model = Schema.Struct({
  recording: Schema.NullOr(PortableRecording),
  cursor: Schema.Int,
  playing: Schema.Boolean,
  rate: Rate,
  run: Schema.Int,
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const Message = UiSchema.TaggedEnum({
  FileSelected: { file: Schema.instanceOf(File) },
  Loaded: { recording: PortableRecording },
  LoadFailed: { reason: Schema.String },
  Sought: { cursor: Schema.Int },
  PlaybackToggled: {},
  RateChanged: { rate: Rate },
  Advanced: { cursor: Schema.Int, run: Schema.Int },
});

const ReadRecording = Command.make(
  "ReadRecording",
  { args: { file: Schema.instanceOf(File) }, mode: "switch" },
  ({ file }) => file.size > 8 * 1024 * 1024
    ? Effect.succeed(Message.LoadFailed({ reason: "Choose a recording smaller than 8 MiB." }))
    : HtmlFiles.readAsText(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PortableRecording))),
      Effect.match({
        onSuccess: (recording) => Message.Loaded({ recording }),
        onFailure: () => Message.LoadFailed({ reason: "This file is not a valid Minekube recording." }),
      }),
    ),
);

const timestamp = (millis: number) => `${(millis / 1000).toFixed(2)} s`;
const formatJson = (value: Schema.Json) => JSON.stringify(value, null, 2);

export const ReplayViewer = Html.component({
  name: "ReplayViewer",
  model: Model,
  message: Message,
}).make({
  init: () => ({
    recording: null, cursor: 0, playing: false, rate: 1, run: 0, loading: false, error: null,
  } satisfies typeof Model.Type),
  update: {
    FileSelected: ($, { file }) =>
      $.evolve({ loading: true, playing: false, error: null }).run(ReadRecording.make({ file })),
    Loaded: ($, { recording }) =>
      $.evolve({ recording, cursor: 0, playing: false, loading: false, run: $.model.run + 1 }),
    LoadFailed: ($, { reason }) => $.evolve({ loading: false, error: reason }),
    Sought: ($, { cursor }) => $.evolve({
      cursor: Math.max(0, Math.min(cursor, ($.model.recording?.steps.length ?? 1) - 1)),
      playing: false,
    }),
    PlaybackToggled: ($) => {
      if ($.model.playing) return $.evolve({ playing: false });
      const count = $.model.recording?.steps.length ?? 0;
      if (count < 2) return $.model;
      return $.evolve({
        playing: true, run: $.model.run + 1,
        cursor: $.model.cursor >= count - 1 ? 0 : $.model.cursor,
      });
    },
    RateChanged: ($, { rate }) => $.evolve({ rate, run: $.model.run + 1 }),
    Advanced: ($, { cursor, run }) => {
      const last = ($.model.recording?.steps.length ?? 0) - 1;
      if (!$.model.playing || run !== $.model.run || cursor !== $.model.cursor + 1 || cursor > last) return $.model;
      return $.evolve({ cursor, playing: cursor < last });
    },
  },
  subscriptions: ({ model }) => {
    const current = model.recording?.steps[model.cursor];
    const next = model.recording?.steps[model.cursor + 1];
    if (!model.playing || !current || !next) return [];
    const delay = Math.max(0, next.receivedAt - current.receivedAt) / model.rate;
    return [Subscription.make("replay", [model.run, model.cursor + 1, delay] as const, ([run, cursor, delay]) =>
      Stream.fromEffect(Effect.sleep(delay).pipe(Effect.as(Message.Advanced({ cursor, run }))))
    )];
  },
  view: (h, model) => {
    const { recording, cursor, playing, loading, error, rate } = model;
    const steps = recording?.steps ?? [];
    const step = steps[cursor];
    const initialTime = steps[0]?.receivedAt ?? 0;
    const last = steps.length - 1;
    return h.main.class("replay-page").children(
      h.header.class("replay-header").children(
        h.a.attr("href", "/").children("Minekube"),
        h.span("Games tools"),
      ),
      h.section.class("replay-intro").children(
        h.p.class("replay-label").children("Rule trace"),
        h.h1("Match replay"),
        h.p("Inspect the events, decisions, and server acknowledgements from a recorded match."),
      ),
      h.section.class("replay-panel").children(
        h.div.class("replay-load").children(
          h.label.attr("for", "replay-file").children("Open recording"),
          h.input.attr("id", "replay-file").attr("type", "file").attr("accept", ".json,application/json").on(
            "change",
            ({ files }) => files?.[0] ? Message.FileSelected({ file: files[0] }) : undefined,
          ),
        ),
        h.p.class("replay-hint").children("The file stays in this browser."),
        loading && h.p.attr("role", "status").children("Reading recording…"),
        error && h.p.class("replay-error").attr("role", "alert").children(error),
      ),
      recording && !step && h.p.attr("role", "status").children("This recording has no events."),
      step && h.section.class("replay-panel").attr("aria-label", "Timeline").children(
        h.div.class("replay-timeline").children(
          h.div.class("replay-current").children(
            h.p.class("replay-label").children(`${recording?.game} · event ${step.sequence}`),
            h.h2(step.event._tag),
          ),
          h.span.class(`replay-status replay-status--${step.status}`).children(step.status),
        ),
        recording?.dropped ? h.p.class("replay-hint").children(`${recording.dropped} earlier events were outside the recording window.`) : null,
        h.input.class("replay-slider")
          .attr("type", "range").attr("min", "0").attr("max", String(last))
          .attr("aria-label", "Event position").attr("aria-valuetext", `Event ${step.sequence}`)
          .prop("value", String(cursor)).prop("disabled", last < 1)
          .on("input", ({ value }) => Message.Sought({ cursor: Number(value) })),
        h.div.class("replay-times").children(
          h.span(`${timestamp(Math.max(0, step.receivedAt - initialTime))} from first retained event`),
          h.span(`${cursor + 1} of ${steps.length}`),
        ),
        h.div.class("replay-controls").children(
          h.button.attr("type", "button").prop("disabled", cursor === 0)
            .on("click", Message.Sought({ cursor: cursor - 1 })).children("Previous"),
          h.button.class("replay-primary").attr("type", "button").prop("disabled", last < 1 || loading)
            .on("click", Message.PlaybackToggled()).children(playing ? "Pause" : "Play"),
          h.button.attr("type", "button").prop("disabled", cursor === last)
            .on("click", Message.Sought({ cursor: cursor + 1 })).children("Next"),
          h.label.class("replay-speed").children(
            "Speed",
            h.select.prop("value", String(rate)).on("change", ({ value }) => {
              const next = Rate.literals.find((rate) => String(rate) === value);
              return next === undefined ? undefined : Message.RateChanged({ rate: next });
            }).children(...Rate.literals.map((value) => h.option.attr("value", String(value)).children(`${value}×`))),
          ),
        ),
      ),
      step && h.div.class("replay-details").children(
        h.section.class("replay-panel").children(h.h2("Event"), h.pre(formatJson(step.event))),
        h.section.class("replay-panel").children(
          h.h2("Resulting game state"),
          step.plan?.model === undefined ? h.p("No state was recorded for this event.") : h.pre(formatJson(step.plan.model)),
        ),
        h.section.class("replay-panel").children(
          h.h2("Planned actions"),
          step.plan ? h.pre(formatJson(step.plan.actions)) : h.p("No plan was recorded for this event."),
        ),
        h.section.class("replay-panel").children(
          h.h2("Server acknowledgements"),
          h.pre(formatJson(step.acknowledged)),
        ),
      ),
    );
  },
});
