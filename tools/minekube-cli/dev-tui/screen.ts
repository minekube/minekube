/**
 * The full-screen view of `mk dev`, an Effect UI component on OpenTUI. It reads the session as messages (`DevFeed`),
 * keeps what it shows in its Model, and asks `mk dev` for everything else through one Command (`Acts`): a pure view
 * over the same stream and the same actions as the lines.
 *
 * On a wide terminal the Status pane is on the left, what to do Next and the Log on the right; narrower, the parts
 * go into one row over Next and the Log; on a small one only that row and the log show. The keys are at the bottom.
 */
import { Array, Context, Effect, Option, Stream } from "effect";
import { Subscription } from "effect/ui";
import { OpenTui, OpenTuiCommand, OpenTuiSubscription } from "@effect/ui-opentui";
import { TextAttributes } from "@opentui/core";
import { Acts } from "./act.ts";
import { Message, Model, Props } from "./model.ts";
import {
  consoleRow,
  deployRows,
  editorRows,
  footer,
  geometry,
  header,
  joinRow,
  logRows,
  logStatus,
  paletteRows,
  status,
  strip,
  tabAt,
  tabRow,
  setupRows,
  targetRows,
  tooSmall,
  versionRows,
} from "./panes.ts";
import { type Row, spaces, type Tone } from "./text.ts";
import { ended, event, initial, listed, listFailed, needsChoice, needsSetup, type Out, paste, planFailed, planned, press, resized, scrolled, setUpDone } from "./update.ts";

/** The session's events as the view's messages, its end, and the clock's ticks: what `run.ts` feeds the view. */
export class DevFeed extends Context.Service<DevFeed, Stream.Stream<Message>>()("@minekube/cli/dev-tui/screen/DevFeed") {}

/** The colors of each tone, for a dark terminal and a light one. */
const palettes = {
  dark: {
    text: "#c9d1d9",
    dim: "#7d8590",
    accent: "#58a6ff",
    good: "#3fb950",
    warn: "#d29922",
    bad: "#f85149",
    info: "#56d4dd",
    key: "#79c0ff",
    bar: "#e6edf3",
    barBackground: "#262c36",
    border: "#3d444d",
    dialog: "#161b22",
  },
  light: {
    text: "#1f2328",
    dim: "#656d76",
    accent: "#0969da",
    good: "#1a7f37",
    warn: "#9a6700",
    bad: "#cf222e",
    info: "#1b7c83",
    key: "#0550ae",
    bar: "#1f2328",
    barBackground: "#e6eaef",
    border: "#c8d1da",
    dialog: "#f6f8fa",
  },
} as const;

type Palette = (typeof palettes)[keyof typeof palettes];

const colorOf = (palette: Palette, shade: Tone | undefined) => palette[shade ?? "text"];

/** The Commands for what an update asks. */
const commands = (out: ReadonlyArray<Out>) =>
  Array.map(out, (asked) => {
    switch (asked._tag) {
      case "Quit":
        return OpenTuiCommand.quit();
      case "Clipboard":
        return OpenTuiCommand.writeClipboardText(asked.text, ({ status }) =>
          status === "written" || status === "sent"
            ? Message.Told({ text: `Copied ${asked.text}: paste it into Multiplayer → Direct Connection`, bad: false })
            : Message.Told({ text: `Could not copy it here; the address is ${asked.text}`, bad: true }));
      default:
        return Acts.make({ act: asked });
    }
  });

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Effect UI component, `(h, options) => Child`, has no pipeable form.
export const DevScreen = OpenTui.component({ name: "DevScreen", props: Props, model: Model, message: Message }).make({
  init: ({ props }) => initial(props),
  update: {
    Event: ($, message) => $.set(event({ model: $.model, message })),
    Ended: ($, { why }) => {
      const next = ended({ model: $.model, why });
      return $.set(next.model).run(...commands(next.out));
    },
    Tick: ($, { now }) => $.evolve({ now, notice: (notice) => (notice !== null && notice.until <= now ? null : notice) }),
    Resized: ($, { columns, rows }) => $.set(resized({ model: $.model, columns, rows })),
    Pressed: ($, message) => {
      const next = press({ model: $.model, pressed: message });
      return $.set(next.model).run(...commands(next.out));
    },
    Pasted: ($, { text }) => $.set(paste({ model: $.model, text }).model),
    Scrolled: ($, { rows }) => $.set(scrolled({ model: $.model, rows })),
    ClickedTab: ($, { tab }) => $.evolve({ tab, scroll: 0 }),
    Finished: ($, { key }) => $.evolve({ running: (running) => Array.filter(running, (one) => one !== key) }),
    Told: ($, { text, bad }) => $.evolve({ notice: { text, bad, until: $.model.now + 5000 } }),
    Planned: ($, { plan }) => $.set(planned({ model: $.model, plan })),
    PlanFailed: ($, { reason }) => $.set(planFailed({ model: $.model, reason })),
    NeedsSetup: ($, { setup }) => $.set(needsSetup({ model: $.model, setup })),
    NeedsChoice: ($, { targets }) => $.set(needsChoice({ model: $.model, targets })),
    SetUpDone: ($, { plan }) => {
      const next = setUpDone({ model: $.model, plan });
      return $.set(next.model).run(...commands(next.out));
    },
    Listed: ($, { versions }) => $.set(listed({ model: $.model, versions })),
    ListFailed: ($, { reason }) => $.set(listFailed({ model: $.model, reason })),
  },
  subscriptions: () => [
    Subscription.make("session", Stream.unwrap(Effect.service(DevFeed))),
    OpenTuiSubscription.onKeyPress((key) =>
      key.eventType === "release"
        ? undefined
        : Message.Pressed({ key: key.key, sequence: key.sequence, ctrl: key.ctrl, shift: key.shift, meta: key.meta || key.option })
    , { preventDefault: true }),
    OpenTuiSubscription.onPaste(({ text }) => Message.Pasted({ text })),
    OpenTuiSubscription.onResize(({ width, height }) => Message.Resized({ columns: width, rows: height })),
  ],
  view: (h, model) => {
    const palette = palettes[h.props.theme];
    const text = (row: Row) =>
      h.text.style({ wrapMode: "none", height: 1, flexShrink: 0 }).children(...Array.map(Array.filter(row, (part) => part.text !== ""), (part) =>
        h.span.style({
          fg: colorOf(palette, part.tone),
          ...(part.bar === true ? { bg: palette.barBackground } : {}),
          attributes: (part.bold === true ? TextAttributes.BOLD : 0) | (part.underline === true ? TextAttributes.UNDERLINE : 0),
        }).children(part.text)
      ));
    const rows = (all: ReadonlyArray<Row>) => Array.map(all, text);
    const boxed = (title: string, size: { readonly width?: number; readonly height: number }) =>
      h.box.style({
        border: true,
        borderStyle: "rounded",
        borderColor: palette.border,
        title: ` ${title} `,
        titleColor: palette.dim,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        flexShrink: 0,
        height: size.height,
        ...(size.width === undefined ? {} : { width: size.width }),
      });
    const { columns } = model;
    const g = geometry(model);
    if (g.layout === "TooSmall") return h.box.style({ flexDirection: "column", width: columns, height: model.rows }).children(...rows(tooSmall(model)));

    const { rows: logLines, scroll } = logRows({ model, columns: g.log.columns, rows: g.log.rows });
    // Array.makeBy makes at least one: the empty rows are made only where there is room for them.
    const filled = (all: ReadonlyArray<Row>, count: number, width: number) => [...all.slice(0, count), ...(all.length < count ? Array.makeBy(count - all.length, (): Row => [{ text: spaces(width) }]) : [])];
    const logPane = [
      text(tabRow({ model, columns: g.tabs.columns })).on("mousedown", ({ x }) =>
        Option.match(tabAt({ model, column: x - g.tabs.left, columns: g.tabs.columns }), { onNone: () => undefined, onSome: (tab) => Message.ClickedTab({ tab }) })),
      ...rows(filled(logLines, g.log.rows, g.log.columns)),
      text(logStatus({ model, columns: g.log.columns, scroll })),
    ];
    const wheel = ({ scroll: wheelScroll }: { readonly scroll?: { readonly direction: string } | undefined }) =>
      wheelScroll?.direction === "up" ? Message.Scrolled({ rows: 3 }) : wheelScroll?.direction === "down" ? Message.Scrolled({ rows: -3 }) : undefined;

    const body = g.layout === "Wide"
      ? h.box.style({ flexDirection: "row", height: g.logBox.top + g.logBox.rows - 2, flexShrink: 0 }).children(
        boxed("Status", { width: g.side, height: g.logBox.top + g.logBox.rows - 2 }).children(...rows((() => {
          const all = status({ model, columns: g.side - 4 });
          const room = g.logBox.top + g.logBox.rows - 4;
          return all.length <= room ? all : [...all.slice(0, room - 1), [{ text: "…", tone: "dim" as const }]];
        })())),
        h.box.style({ flexDirection: "column", width: columns - g.side, flexShrink: 0 }).children(
          boxed("Next", { height: g.steps.length + 2 }).children(...rows(g.steps)),
          boxed("Log", { height: g.logBox.rows }).on("mousescroll", wheel).children(...logPane),
        ),
      )
      : g.layout === "Narrow"
      ? h.box.style({ flexDirection: "column", flexShrink: 0 }).children(
        text(strip({ model, columns })),
        boxed("Next", { height: g.steps.length + 2 }).children(...rows(g.steps)),
        boxed("Log", { height: g.logBox.rows }).on("mousescroll", wheel).children(...logPane),
      )
      : h.box.style({ flexDirection: "column", flexShrink: 0 }).children(
        text(strip({ model, columns })),
        h.box.style({ flexDirection: "column", paddingLeft: 1, paddingRight: 1, height: g.logBox.rows, flexShrink: 0 }).on("mousescroll", wheel).children(...logPane),
      );

    const dialog = model.dialog;
    const overlay = (() => {
      if (dialog === null) return [];
      const width = Math.min(dialog._tag === "Palette" ? 72 : 76, columns - 4);
      const inner = width - 4;
      const most = Math.max(3, model.rows - 12);
      const content = dialog._tag === "Palette"
        ? paletteRows({ query: dialog.query, index: dialog.index, columns: inner, most })
        : dialog._tag === "Editors"
        ? editorRows({ model, columns: inner, most })
        : dialog._tag === "Listing" || dialog._tag === "Versions"
        ? versionRows({ model, columns: inner, most })
        : dialog._tag === "Setup"
        ? setupRows({ model, columns: inner, room: model.rows - 4 })
        : dialog._tag === "Targets"
        ? targetRows({ model, columns: inner, most })
        : deployRows({ model, columns: inner });
      const height = Math.min(model.rows - 2, content.length + 2);
      const title = dialog._tag === "Palette" ? "Commands" : dialog._tag === "Editors" ? "Editor" : dialog._tag === "Listing" || dialog._tag === "Versions" ? "Versions" : "Deploy";
      return [
        h.box.style({
          position: "absolute",
          left: Math.floor((columns - width) / 2),
          top: Math.max(1, Math.floor((model.rows - height) / 3)),
          width,
          height,
          zIndex: 10,
          border: true,
          borderStyle: "rounded",
          borderColor: palette.accent,
          backgroundColor: palette.dialog,
          title: ` ${title} `,
          titleColor: palette.accent,
          paddingLeft: 1,
          paddingRight: 1,
          flexDirection: "column",
        }).children(...rows(content.slice(0, height - 2))),
      ];
    })();

    return h.box.style({ flexDirection: "column", width: columns, height: model.rows }).children(
      text(header({ model, columns })),
      text(joinRow({ model, columns })),
      body,
      ...(model.console === null ? [] : [text(consoleRow({ model, columns }))]),
      text(footer({ model, columns })),
      ...overlay,
    );
  },
});
