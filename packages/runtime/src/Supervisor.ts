import { Array, DateTime, Effect, Schema } from "effect";
import { Command, Component, UiSchema, View } from "effect/ui";
import type { Host } from "./host.ts";

/**
 * Keeps a bundle's component running through its bugs. Every Effect UI child is a failure boundary, but a failed
 * root unmounts for good, so the game is this root's child: when it fails (a defect in `update`,
 * a Command, or a Subscription), it starts over from `init` under a new key, like a reload without
 * state. A game that fails more than {@link restartsPerMinute} times a minute stays off until its
 * next revision, so a crash in `init` cannot loop on the server thread.
 */
export const restartsPerMinute = 3;

export const SupervisorMessage = UiSchema.TaggedEnum({
  FailedGame: { at: Schema.Finite },
});

/** Tells developers that the game restarted, or that it stopped. */
export class ReportRestart extends Command.Service<ReportRestart>()("minekube/ReportRestart", {
  args: { restarts: Schema.Int, stopped: Schema.Boolean },
}) {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Effect UI component, `(h, options) => Child`, whose signature effect/ui defines.
export const Supervisor = Component.define({
  name: "Minekube",
  model: Schema.Struct({
    restarts: Schema.Int,
    recent: Schema.Array(Schema.Finite),
    stopped: Schema.Boolean,
  }),
  message: SupervisorMessage,
}).logic({
  init: ($) => $.set({ restarts: 0, recent: [], stopped: false }),
  update: {
    FailedGame: ($, { at }) => {
      const recent = [...Array.filter($.model.recent, (time) => at - time < 60_000), at];
      const stopped = recent.length > restartsPerMinute;
      const restarts = stopped ? $.model.restarts : $.model.restarts + 1;
      return $.set({ restarts, recent, stopped }).run(ReportRestart.make({ restarts, stopped }));
    },
  },
});

export const reportRestart = (host: Host) =>
  ReportRestart.toLayer(Effect.succeed(({ restarts, stopped }) =>
    Effect.sync(() =>
      host.report(
        stopped
          ? `the game failed more than ${restartsPerMinute} times in a minute and stays off until its next revision`
          : `the game failed and started over from init (restart ${restarts})`,
      )
    )
  ));

/** The supervisor around `game`, in the platform's vocabulary: its child, keyed by restart. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Mount's one call wraps a component for a platform's define; there is no subject to pipe.
export const around = <E extends View.Elements, Props, Events, R>(
  define: Component.Define<E>,
  game: Component.Mountable<Props, Events, R>,
  props: Props,
) =>
  define(Supervisor).make({
    view: (h, model) =>
      model.stopped
        ? View.text("")
        : game(h, {
          key: String(model.restarts),
          props,
          onFailure: () => SupervisorMessage.FailedGame({ at: DateTime.toEpochMillis(DateTime.nowUnsafe()) }),
        }),
  });
