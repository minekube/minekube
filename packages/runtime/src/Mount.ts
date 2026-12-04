import { Effect, Layer } from "effect";
import { type Component, Renderer, type View } from "effect/ui";
import type { Host } from "./host.ts";
import * as Recording from "./Recording.ts";
import * as Supervisor from "./Supervisor.ts";
import * as Tree from "./Tree.ts";

export interface Options<E extends View.Elements, Props, Events, R> {
  /** The platform's `Component.withElements(vocabulary)`. */
  readonly define: Component.Define<E>;
  /** The vocabulary's name, which the tree host accepts. */
  readonly elements: string;
  readonly component: Component.Mountable<Props, Events, R>;
  readonly props: Props;
  readonly host: Host;
  readonly recordings: java.nio.file.Path;
  readonly wireHost: Parameters<typeof Recording.hello>[0];
}

/**
 * Mounts a bundle's component under the `Supervisor`, with its message log recorded (see
 * `Recording`). Runs until the revision stops; then the component unmounts and the recording ends.
 * The platform packages (`Game.mount`, `Client.mount`) fill in the options.
 */
export const mount = <E extends View.Elements, Props, Events, R>(
  options: Options<E, Props, Events, R>,
): Effect.Effect<never, never, Exclude<R, Renderer.Renderer>> =>
  Effect.scoped(Effect.andThen(
    Renderer.mount(Supervisor.around(options.define, options.component, options.props), {}, Tree.container()),
    Effect.never,
  )).pipe(
    Effect.provide(Layer.mergeAll(
      Renderer.layer(Tree.host(options.elements)),
      Recording.layer({ host: options.host, directory: options.recordings, wireHost: options.wireHost }),
      Supervisor.reportRestart(options.host),
    )),
  ) as never;
