import type * as World from "../world/World.ts";

// Places players walk into: an area that reports who comes and goes, a portal that takes whoever steps in, a platform
// that knows who waits on it. Headless: who is where is the consumer's to keep, the zone and what marks it are its to
// draw.
//
//   Portal({
//     onEnter: ({ player }) => Message.Travel({ player, to: "arena" }),
//     view: (portal) => h.region(arch(h), portal.zone(h.zone.from(-2, 1, 0).to(2, 5, 0))),
//   })
//
// | Part   | Element                                   |
// | :----- | :---------------------------------------- |
// | `zone` | a `zone`: entering and leaving it reports |

export interface Props<Msg, A> {
  readonly onEnter?: ((event: World.ZoneEvent) => Msg | undefined) | undefined;
  readonly onLeave?: ((event: World.ZoneEvent) => Msg | undefined) | undefined;
  readonly view: (area: Parts<Msg>) => A;
}

export interface Parts<Msg> {
  readonly zone: <B extends World.Element<Msg, any, any, any>>(builder: B) => B;
}

/** An area: reports players entering and leaving its zone. */
export const Area = <Msg, A>(props: Props<Msg, A>): A =>
  props.view({
    zone: <B extends World.Element<Msg, any, any, any>>(builder: B): B => {
      const { onEnter, onLeave } = props;
      const entering = onEnter === undefined ? builder : builder.on("enter", onEnter);
      return onLeave === undefined ? entering : entering.on("leave", onLeave);
    },
  });

/** A portal: whoever enters its zone goes; the consumer decides where. */
export const Portal = <Msg, A>(props: { readonly onEnter: (event: World.ZoneEvent) => Msg | undefined; readonly view: (portal: Parts<Msg>) => A }): A =>
  Area({ onEnter: props.onEnter, view: props.view });

/** A platform: players waiting on it, as they come and go. */
export const Platform = Area;
