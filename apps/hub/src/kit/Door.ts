import type * as World from "../world/World.ts";

// A door or gate: something a player opens and closes by using it. Headless: whether it is open is the consumer's, it
// reports the toggle it asks for, and the consumer draws its parts (the style chooses the blocks):
//
//   Door({
//     open: model.gate,
//     onToggle: (open) => Message.Gate({ open }),
//     view: (door) => h.region(door.frame(h.box.from(-3, 0, 0).to(3, 6, 0).fill("walls").block(copper)), door.panel(panel(h, door.open))),
//   })
//
// | Part    | Element                                                   |
// | :------ | :-------------------------------------------------------- |
// | `panel` | what opens: a click on it toggles                         |
// | `frame` | what stays: a click on it toggles too, unless `panelOnly` |

export interface Props<Msg, A> {
  readonly open: boolean;
  /** Ignores clicks: a locked door. */
  readonly disabled?: boolean | undefined;
  /** Only the panel opens it, not the frame. */
  readonly panelOnly?: boolean | undefined;
  /** The open state it asks for: the opposite of `open`. */
  readonly onToggle: (open: boolean, event: World.BlockEvent) => Msg | undefined;
  readonly view: (door: Parts<Msg>) => A;
}

export interface Parts<Msg> {
  readonly open: boolean;
  readonly disabled: boolean;
  readonly panel: <B extends World.Element<Msg, any, any, any>>(builder: B) => B;
  readonly frame: <B extends World.Element<Msg, any, any, any>>(builder: B) => B;
}

export const Door = <Msg, A>(props: Props<Msg, A>): A => {
  const disabled = props.disabled ?? false;
  const toggle = <B extends World.Element<Msg, any, any, any>>(builder: B): B =>
    disabled ? builder : builder.on("click", (event: World.BlockEvent) => props.onToggle(!props.open, event));
  return props.view({
    open: props.open,
    disabled,
    panel: toggle,
    frame: (builder) => (props.panelOnly === true ? builder : toggle(builder)),
  });
};
