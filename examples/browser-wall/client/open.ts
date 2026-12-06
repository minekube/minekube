import { Client, MinecraftClient } from "@minekube/client";
import { Array, Effect, Option, Schedule } from "effect";
import { View } from "effect/ui";
import { TypeAddress, Typist, TypistMessage } from "./WallViewer.ts";

// Types an address into the dialog the address bar opened, and presses its Open button, as a player does.
const EditBox = Java.type("net.minecraft.client.gui.components.EditBox");
const AbstractButton = Java.type("net.minecraft.client.gui.components.AbstractButton");
const ContainerEventHandler = Java.type("net.minecraft.client.gui.components.events.ContainerEventHandler");
const KeyEvent = Java.type("net.minecraft.client.input.KeyEvent");
const enter = 257;

/** Every widget in `container`, also those inside others: a dialog keeps its inputs in a scrolling container. */
const widgetsOf = (
  container: net.minecraft.client.gui.components.events.ContainerEventHandler,
): ReadonlyArray<net.minecraft.client.gui.components.events.GuiEventListener> =>
  Array.flatMap(Java.from(container.children()), (widget) =>
    widget instanceof ContainerEventHandler ? [widget, ...widgetsOf(widget)] : [widget]);

const Commands = TypeAddress.toLayer(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  /** The dialog's address field and Open button, if the dialog shows. */
  const dialog = Effect.suspend(() => {
    const screen = minecraft.gui.screen();
    const widgets = screen === null ? [] : widgetsOf(screen);
    const field = Array.findFirst(widgets, (widget) => widget instanceof EditBox);
    const open = Array.findFirst(
      Array.filter(widgets, (widget) => widget instanceof AbstractButton),
      (button) => button.getMessage().getString() === "Open",
    );
    if (Option.isNone(field) || Option.isNone(open)) return Effect.fail("no dialog yet");
    return Effect.succeed({ field: field.value, open: open.value });
  });
  return ({ address }) =>
    Effect.gen(function* () {
      // The client opens the dialog when the server's packet arrives; the client has no event for a new screen.
      const { field, open } = yield* dialog.pipe(Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }), Effect.orDie);
      field.setValue(address);
      open.onPress(new KeyEvent(enter, 0, 0));
      return TypistMessage.Opened({ address });
    });
}));

const Typing = Client.component(Typist).make({ view: () => View.text("") });

export default Client.make(Client.mount(Typing, { address: "example.com" }).pipe(Effect.provide(Commands)));
