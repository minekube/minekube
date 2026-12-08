import type * as World from "../world/World.ts";

// A button, a pressure plate or a lever: something a player presses by using it or stepping on it. Headless: a lever's
// state is the consumer's (`on`), it reports each press, and the consumer draws it.
//
//   Pressable({ onPress: () => Message.Rang(), view: (bell) => bell.button(h.block.at(0, 1, 0).block("minecraft:bell")) })
//
// | Part     | Element                                        |
// | :------- | :--------------------------------------------- |
// | `button` | pressed by a click                             |
// | `plate`  | pressed by stepping on it                      |
// | `lever`  | a button whose state flips: `onPress` gets it  |

export interface Props<Msg, A> {
  /** A lever's state; buttons and plates have none. */
  readonly on?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  /** For a lever, the state it asks for; otherwise `on` as given. */
  readonly onPress: (on: boolean, event: World.BlockEvent) => Msg | undefined;
  readonly view: (pressable: Parts<Msg>) => A;
}

export interface Parts<Msg> {
  readonly on: boolean;
  readonly button: <B extends World.Element<Msg, any, any, any>>(builder: B) => B;
  readonly plate: <B extends World.Element<Msg, any, any, any>>(builder: B) => B;
  readonly lever: <B extends World.Element<Msg, any, any, any>>(builder: B) => B;
}

export const Pressable = <Msg, A>(props: Props<Msg, A>): A => {
  const on = props.on ?? false;
  const disabled = props.disabled ?? false;
  const press = (flip: boolean) => <B extends World.Element<Msg, any, any, any>>(builder: B, event: "click" | "step"): B =>
    disabled ? builder : builder.on(event, (payload: World.BlockEvent) => props.onPress(flip ? !on : on, payload));
  return props.view({
    on,
    button: (builder) => press(false)(builder, "click"),
    plate: (builder) => press(false)(builder, "step"),
    lever: (builder) => press(true)(builder, "click"),
  });
};
