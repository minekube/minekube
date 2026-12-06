import { Effect, type Scope } from "effect";
import { type Command, type Component, Renderer, type View } from "effect/ui";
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
 * What a component that requires `R` still requires once mounted: `mount` provides the framework's
 * services, the Scope, the Renderer and the Supervisor's restart reports.
 */
export type Requires<R> = Exclude<Exclude<Exclude<R, Command.FrameworkService>, Scope.Scope>, Renderer.Renderer | Supervisor.ReportRestart>;

/**
 * Mounts a bundle's component under the `Supervisor`, with its message log recorded (see
 * `Recording`). Runs until the revision stops; then the component unmounts and the recording ends.
 * The platform packages (`Paper.mount`, `Client.mount`) fill in the options.
 */
export const mount = <E extends View.Elements, Props, Events, R>(
  options: Options<E, Props, Events, R>,
): Effect.Effect<never, never, Requires<R> | Renderer.HostOf<E>> =>
  Effect.scoped(Effect.andThen(
    Renderer.mount(Supervisor.around(options.define, options.component, options.props), {}, Tree.container()),
    Effect.never,
  )).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- mount is a bundle's entry point: the revision's whole program, with what its component runs on.
    Effect.provide([
      Renderer.layer(Tree.host(options.elements)),
      Recording.layer({ host: options.host, directory: options.recordings, wireHost: options.wireHost }),
      Supervisor.reportRestart(options.host),
    ]),
  );
