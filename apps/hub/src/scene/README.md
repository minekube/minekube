# Scene: Effect UI in the world

A Minecraft vocabulary for Effect UI. A component's view shows players things in the world (text, blocks and items that float, pictures, boxes that take clicks) and on their screen (the boss bar, the action bar, titles, dialogs, the tab list), as elements with typed props. The host turns each render into the few changes it needs. It is built in the hub first and moves to the SDK once it has proven itself, so nothing here knows the hub.

## Files

- `Minecraft.ts`: the vocabulary (`name: "minecraft"`). It holds the Schemas of the props, the element builders, the `Platform` a platform binds, and `Elements`.
- `Host.ts`: the Effect UI host. Its nodes are shaped like `@minekube/runtime`'s `Tree`. At the end of each flush it hands the platform a list of `Op`s:
  - `Spawn` a thing, in its scope (world and viewer);
  - `Update` only the props that changed, compared by value;
  - `Despawn` it.
  `fire` sends clicks back to the view. `Host.test.ts` tests it against a fake platform.
- `minestom.ts`: the Minestom side, with `Scene.component` and `Scene.mount`. Displays and interactions are entities; a picture is glow item frames with maps; bars, titles and dialogs are Adventure's; the tab list is the player list's header, footer and entries; a viewer's scale is the player's `minecraft:scale` attribute. When the revision stops, everything it showed goes away.
- `Palette.ts`: the colors a map can show and the nearest of them to a pixel, on any platform. `image.ts` decodes and scales an image with the JDK.

## Elements

| Element | Holds | Props (builder methods) | Events |
| --- | --- | --- | --- |
| `world` | anything | `.instance(world)`, the platform's own world type | |
| `viewer` | anything, for one player only | `.player(uuid)`, `.scale(size)` (that player's size, smooth per tick) | |
| `textDisplay` | text, `span`s | `.at .facing .glide`, `.scale .translate .rotate .transform .interpolate`, `.billboard .brightness .viewRange .glow`, `.background .shadow .lineWidth .seeThrough .align .opacity` | |
| `blockDisplay` | nothing | as displays, `.block("minecraft:oak_stairs[facing=east]")` | |
| `itemDisplay` | nothing | as displays, `.item("minecraft:trial_key")` | |
| `picture` | nothing | `.at .facing`, `.image(dataUrl)` (a PNG or JPEG), `.size(columns, rows)` in blocks; it snaps to the block grid | |
| `interaction` | nothing | `.at .facing`, `.size(width, height)` | `click`: `Click { player, hand, attack }` |
| `bossBar` | text, `span`s | `.progress .color .overlay` | |
| `actionBar` | text, `span`s | (kept on screen while the element exists) | |
| `title` | text, `span`s | `.subtitle .times` | |
| `dialog` | text, `span`s, `button`s; with no button but its exit, a notice | `.heading .columns .width .closable` | |
| `button` | text, `span`s | `.copy .link .tooltip .width .exit` | `click`: `DialogSubmit { player, values }` |
| `tabList` | a `header`, a `footer`, `listEntry`s | | |
| `header`, `footer` | text, `span`s | | |
| `listEntry` | text, `span`s: the player's name in the list | `.player(uuid)`, `.order(n)` (higher first) | |
| `span` | text, `span`s | `.color .bold .italic .underlined .strikethrough .obfuscated .font .click .hover` | |

Displays, pictures and interactions need a `world` around them. Bars, titles, dialogs and the tab list outside a `viewer` are for everyone in their world, or on the server when no world is around them.

## Use

```ts
const Game = Scene.component(Logic).make({
  view: (h, model) =>
    h.world.instance(world).children(
      h.textDisplay.at(0, 70, 0).scale(2).billboard("center").children("Hello ", h.span.color("gold").children(model.name)),
      h.interaction.at(0, 69, 0).size(1, 2).on("click", (click) => Message.Clicked({ player: click.player })),
      Array.map(model.players, (player) =>
        h.viewer.player(player.id).key(player.id).scale(player.small ? 0.25 : 1).children(h.actionBar(`hello ${player.name}`))),
    ),
});
yield* Scene.mount(Game, {});
```

The root of a tag is callable (`h.actionBar("text")`); once you chain a method, add children with `.children(...)`. Per-player state belongs in a child component keyed by the player, inside its `viewer`, not in a mount per player.

## Measured

The host alone, in Bun, re-rendering every display each time (its position, scale and text):

| Setup | Time per render and flush | Ops per flush | Share of one core at 20 Hz |
| --- | --- | --- | --- |
| 50 displays, 1 player | 0.25 ms | 51 | 0.5% |
| 50 displays for each of 20 players | 1.9 ms | 1020 | 3.7% |

Displays should still change at 4 to 5 Hz with `.interpolate(ticks)` and let the client animate in between. That leaves packets and tick time to the game.

## Not there yet

- Pictures drawn from Effect UI's `Canvas` shapes, besides images.
- Dialog inputs: `DialogSubmit.values` is always empty.
- The sidebar.
- A Paper side.
- Reference pages and a guide in the docs, which come once this moves to the SDK.
