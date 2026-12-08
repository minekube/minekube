import { Effect, type Scope } from "effect";
import { type Command, type Component, Renderer, type Subscription, View } from "effect/ui";
import type { Host } from "./host.ts";
import * as Recording from "./Recording.ts";
import * as Supervisor from "./Supervisor.ts";
import * as Tree from "./Tree.ts";

/** An Effect UI host to render a view on, and the node to mount it in. */
export interface Surface<N> {
  readonly renderer: Renderer.Host<N>;
  readonly container: N;
}

/**
 * Where a bundle's view renders: into a `Tree` that only keeps it, for a vocabulary that shows nothing itself, named
 * `elements` (the tree host accepts that vocabulary only); or on a `view` of the bundle's own, a surface acquired in
 * the mount's Scope, so whatever it holds in the world is released with the revision.
 */
export type Rendering<N> =
  | { readonly elements: string; readonly view?: undefined }
  | { readonly view: Effect.Effect<Surface<N>, never, Scope.Scope>; readonly elements?: undefined };

export type Options<E extends View.Elements, Props, Events, R, N = Tree.Node> = Rendering<N> & {
  /** The platform's `Component.withElements(vocabulary)`. */
  readonly define: Component.Define<E>;
  readonly component: Component.Mountable<Props, Events, R>;
  readonly props: Props;
  readonly host: Host;
  readonly recordings: java.nio.file.Path;
  readonly wireHost: Parameters<typeof Recording.hello>[0];
};

/**
 * What a component that requires `R` still requires once mounted: `mount` provides the framework's
 * services, the Scope, the Renderer and the Supervisor's restart reports.
 */
export type Requires<R> = Exclude<Exclude<Exclude<Exclude<R, Command.FrameworkService>, Renderer.Renderer>, Scope.Scope>, Supervisor.ReportRestart>;

/**
 * Mounts a bundle's component under the `Supervisor`, with its message log recorded (see
 * `Recording`). Runs until the revision stops; then the component unmounts and the recording ends.
 * The platform packages (`Paper.mount`, `Client.mount`) fill in the options.
 */
export const mount = <E extends View.Elements, Props, Events, R, N = Tree.Node>(
  options: Options<E, Props, Events, R, N>,
): Effect.Effect<never, never, Requires<R> | Renderer.HostOf<E>> =>
  render(options).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- mount is a bundle's entry point: the revision's whole program, with what its component runs on.
    Effect.provide([
      Recording.layer({ host: options.host, directory: options.recordings, wireHost: options.wireHost }),
      Supervisor.reportRestart(options.host),
    ]),
  );

/**
 * Renders `component` under the `Supervisor` as `options` says, until interrupted: then the component unmounts and
 * the surface's Scope closes. `mount` without the recording and the restart reports, which it provides.
 */
export const render = <E extends View.Elements, Props, Events, R, N = Tree.Node>(
  options: Rendering<N> & {
    readonly define: Component.Define<E>;
    readonly component: Component.Mountable<Props, Events, R>;
    readonly props: Props;
  },
): Effect.Effect<never, never, Exclude<Exclude<Exclude<R, Command.FrameworkService>, Renderer.Renderer>, Scope.Scope> | Renderer.HostOf<E> | Supervisor.ReportRestart> => {
  const on = <M>(surface: Surface<M>) =>
    Effect.andThen(Renderer.mount(Supervisor.around(options.define, options.component, options.props), {}, surface.container), Effect.never).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the surface is acquired in the mount's Scope, so its renderer is provided there.
      Effect.provide(Renderer.layer(surface.renderer)),
    );
  return Effect.scoped(
    options.view === undefined
      ? on({ renderer: Tree.host(options.elements), container: Tree.container() })
      : Effect.flatMap(options.view, on),
  );
};

/** The query results a component's `subscriptions` see, as effect/ui types them. */
type Queries<L> = { readonly [K in keyof L]: Component.QueryResultOf<L[K]> };

/**
 * What a platform's `component(logic)` returns: `make` takes the subscriptions of that platform (its events and
 * commands) and, only if the game draws something, a view. A server, proxy or client has nothing to draw, so the view
 * is empty unless given.
 */
export interface Hosted<V extends View.Elements, Name extends string, Props, Model, Msg, Events, R, L, Sl extends string, SR, Ch> {
  make<Sub extends Subscription.Subscription<Msg, unknown> = never>(options: {
    /** The platform's sources of messages, on top of the rules' own: `Paper.event`, `Paper.command`, a timer. */
    readonly subscriptions?: (($: Component.Current<Model, Props, Queries<L>>) => ReadonlyArray<Sub | false | null | undefined>) | undefined;
    readonly view?: ((h: Component.ViewHelper<Props, Msg, V, L, Sl, SR, Ch>, model: Model) => View.Content<Msg>) | undefined;
  }): Component.Component<Name, Props, Model, Msg, Events, R | Exclude<Subscription.Requirements<Sub>, Command.FrameworkService>, V, L, Sl>;
}

/** A platform's `component`: the logic of any game in, its `Hosted` out. */
export interface HostedDefine<V extends View.Elements> {
  <Name extends string, Props, Model, Msg, Events, R, L, Sl extends string, SR, Ch>(
    logic: Component.Logic<Name, Props, Model, Msg, Events, R, L, Sl, SR, Ch>,
  ): Hosted<V, Name, Props, Model, Msg, Events, R, L, Sl, SR, Ch>;
}

/** effect/ui's `Hosted` as `hosted` calls it, and what `hosted` makes of it, whose view is optional. */
interface Finishes {
  make(options: { readonly subscriptions?: unknown; readonly view?: unknown }): unknown;
}

const empty = () => View.text("");

/**
 * A platform's `component`: `define(logic)`, the platform's `Component.withElements(vocabulary)`, with the view
 * optional, since the platforms Minekube runs on draw nothing. effect/ui's `Hosted.make` requires a view, and its
 * requirements of a host's own `init` and `update` do not resolve for a generic logic, so the overload states the
 * type (a game's logic finished with subscriptions only) and the implementation forwards to effect/ui.
 */
export function hosted<V extends View.Elements>(define: Component.Define<V>): HostedDefine<V>;
export function hosted(define: (logic: never) => Finishes): (logic: never) => Finishes {
  return (logic) => {
    const finish = define(logic);
    return { make: (options) => finish.make({ subscriptions: options.subscriptions, view: options.view ?? empty }) };
  };
}
