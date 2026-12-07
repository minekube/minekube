import { Client, MinecraftClient } from "@minekube/client";
import { Array, Clock, Effect, Option, Schedule, String } from "effect";

// The bot of hub.e2e.ts's networks test: in the hub it asks for a login code with /login, and says so once the
// dialog shows it. The test logs in to mk with that code, as a player would. Then the hub shows the bot its networks
// on its own: none yet. The bot takes that dialog and the chat line under it, then asks with /networks until the test
// made a network (nothing deployed to it yet), and again until something is deployed, taking each. Then it presses
// "Join <network>", which transfers it, and says whose world took it in, by the server's brand; and once more, from
// there, as the test's stand-in relay sends the second transfer elsewhere.
const DialogScreen = Java.type("net.minecraft.client.gui.screens.dialog.DialogScreen");
const AbstractButton = Java.type("net.minecraft.client.gui.components.AbstractButton");
const ContainerEventHandler = Java.type("net.minecraft.client.gui.components.events.ContainerEventHandler");
const KeyEvent = Java.type("net.minecraft.client.input.KeyEvent");
const Screenshot = Java.type("net.minecraft.client.Screenshot");
/** Enter, as the key that presses a focused button. */
const enter = 257;

type Button = net.minecraft.client.gui.components.AbstractButton;

/** The buttons of an open dialog, which keeps them in a scrolling container. */
const buttons = (listeners: Iterable<unknown>): ReadonlyArray<Button> =>
  Array.flatMap(Array.fromIterable(listeners), (listener) =>
    listener instanceof AbstractButton ? [listener] : listener instanceof ContainerEventHandler ? buttons(listener.children()) : []);

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  /** Runs `f` on the render thread, where the client's world may be touched. */
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  const say = (what: string) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.log(`hub-net at ${now} ${what}`));
  const shoot = (name: string) =>
    Effect.callback<void>((resume) => {
      Screenshot.grab(minecraft.gameDirectory, `hub-${name}.png`, minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
    }).pipe(Effect.andThen(say(`shot ${name}`)));
  /** The open dialog's title and button labels, if a dialog is open. */
  const dialog = onRender(() => {
    const open = minecraft.gui.screen();
    return open instanceof DialogScreen
      ? Option.some({ title: open.getTitle().getString(), labels: Array.map(buttons(open.children()), (button) => button.getMessage().getString()) })
      : Option.none();
  });
  /** Waits for a dialog titled `title` whose buttons pass `check`, for `seconds`. */
  const waitFor = (title: string, check: (labels: ReadonlyArray<string>) => boolean, seconds: number) =>
    dialog.pipe(
      Effect.flatMap((open) =>
        Option.isSome(open) && open.value.title === title && check(open.value.labels) ? Effect.succeed(open.value) : Effect.fail(`no ${title} yet`)),
      Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4 }),
    );
  const command = (text: string) => onRender(() => minecraft.player?.connection.sendCommand(text));

  // In the world, past the screens of joining.
  yield* onRender(() => minecraft.level !== null && minecraft.player !== null && minecraft.gui.screen() === null).pipe(
    Effect.filterOrFail((ready) => ready, () => "not in the world yet"),
    Effect.retry(Schedule.spaced("250 millis")),
  );
  yield* Effect.sleep("2 seconds");
  yield* command("login");
  yield* waitFor("Log in to mk", (labels) => labels.includes("Copy code"), 30);
  yield* say("coded");

  // Once the test logged in to mk with the code, the hub shows the networks in place of the code: none yet.
  const none = yield* waitFor("Your networks", (labels) => labels.includes("Copy command"), 60);
  yield* Effect.sleep("1 second");
  yield* shoot("networks-none");
  yield* onRender(() => minecraft.gui.setScreen(null));
  yield* Effect.sleep("500 millis");
  yield* shoot("networks-chat");
  yield* say(`none ${Array.join(none.labels, ", ")}`);

  /** Asks with /networks until the dialog's buttons pass `check`. */
  const asking = (check: (labels: ReadonlyArray<string>) => boolean) =>
    command("networks").pipe(
      Effect.andThen(waitFor("Your networks", check, 3)),
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
    );
  const undeployed = yield* asking((labels) => Array.some(labels, (label) => String.endsWith(": deploy first")(label)));
  yield* Effect.sleep("1 second");
  yield* shoot("networks-undeployed");
  yield* say(`undeployed ${Array.join(undeployed.labels, ", ")}`);

  const deployed = yield* asking((labels) => Array.some(labels, String.startsWith("Join ")));
  yield* Effect.sleep("1 second");
  yield* shoot("networks-deployed");
  yield* say(`deployed ${Array.join(deployed.labels, ", ")}`);

  /** Presses the open dialog's "Join" button; its label. */
  const join = onRender(() => {
    const open = minecraft.gui.screen();
    const button = open instanceof DialogScreen ? Array.findFirst(buttons(open.children()), (shown) => String.startsWith("Join ")(shown.getMessage().getString())) : Option.none();
    if (Option.isNone(button)) return "none";
    button.value.onPress(new KeyEvent(enter, 0, 0));
    return button.value.getMessage().getString();
  });
  /** The brand of the server a new connection, after `before`, took the bot into the world of. */
  const landing = (before: unknown) =>
    onRender(() => {
      const connection = minecraft.getConnection();
      const brand = connection === null || connection === before || minecraft.level === null || minecraft.player === null ? null : connection.serverBrand();
      return brand === null ? Option.none() : Option.some(brand);
    }).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 240 }),
      Effect.orElseSucceed(() => "nowhere"),
    );
  const first = yield* onRender(() => minecraft.getConnection());
  yield* say(`pressed ${yield* join}`);
  yield* say(`landed 1 ${yield* landing(first)}`);

  // From there, once more: the hub again, which has the bot's networks.
  yield* Effect.sleep("2 seconds");
  yield* asking((labels) => Array.some(labels, String.startsWith("Join ")));
  const second = yield* onRender(() => minecraft.getConnection());
  yield* say(`pressed again ${yield* join}`);
  yield* say(`landed 2 ${yield* landing(second)}`);
}));
