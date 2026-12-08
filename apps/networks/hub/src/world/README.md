# World: Effect UI for blocks

A vocabulary for Effect UI whose elements are the world's blocks: boxes, lines, arcs, vaults, cylinders and structures, composed in regions that turn and mirror, and zones that report players coming and going. A view describes the world as code; the host reconciles each render into the few block changes it needs, on Minestom as fast as the platform allows (`PERF.md`). Built in the hub first, to move to the SDK once proven: nothing here knows the hub.

## Layers

Four layers, kept apart as in `effect/ui/kit`:

1. **Primitives** (`src/world/`): the vocabulary and its host. Shapes place blocks, later siblings painting over earlier ones; `region` moves, turns and mirrors what it holds, turning stairs, logs and rails with it; `replace` paints only over air, solid blocks or given blocks; `zone` places nothing and reports `enter` and `leave`.

   ```ts
   h.region.at(0, 64, 0).turn(1).children(
     h.box.from(-3, 0, -3).to(3, 0, 3).block(Material.mix([["minecraft:calcite", 7], ["minecraft:polished_diorite", 3]], { grain: 4 })),
     h.vault.from(-3, 1, -3).to(3, 1, 3).block("minecraft:glass"),
   )
   ```

2. **Behaviours** (`src/kit/`, next to the hub's `Board`, `Dialog`, `Key`): logic only, no blocks chosen. Each takes the consumer's builders for its parts and returns them with the behaviour attached; the state is the consumer's. `Door` (a panel and frame, `onToggle`), `Pressable` (button, plate, lever, `onPress`), `Area`, `Portal` and `Platform` (a zone, `onEnter`, `onLeave`); `Board` turns text into split-flap steps.

   ```ts
   Door({ open: model.door, onToggle: (open) => Message.DoorToggled({ open }), view: (door) => Station.door(h, door, at) })
   ```

3. **Design** (`src/styles/`, next to the hub's brand, board and dialog looks): palettes that read as built (`palette.ts`: mixes by noise, each with the stairs and slabs of its look), detail components with depth (`wall.ts` with plinth, pilasters, blind arches and a course; `arch.ts`, `pillar.ts`, `window.ts`, `roof.ts`, `stair.ts`), and the station style that draws behaviours' parts (`station.ts`: a door of copper and glass, a kiosk).

   ```ts
   h.region.at(-21, 64, 16).turn(3).children(Wall(h, { length: 113, height: 6, bay: 8, ...Station.wall }))
   ```

4. **Composition** (`src/Hall.ts`): the hub's hall, behaviours drawn in the station style, placed where HALL.md says. A place (`Place.ts`): blocks for what stands, the scene's displays for what moves or reads (the board's flaps, the wordmark, the clock's hands), in one view. The hub gives it the board's state and the time as props.

## Files

- `World.ts`: the vocabulary (`name: "world"`): Schemas of the props, builders, events (`click`, `break`, `step` on blocks with `BlockEvent`; `enter`, `leave` on zones with `ZoneEvent`).
- `Block.ts`: block states (`BlockId` typed from Minestom's block list), interning to 16 bit numbers, and the turns and mirrors of their properties (`facing`, `axis`, `rotation`, stair shapes, rails, fence sides).
- `Material.ts`: what a shape is made of: a block, a weighted `mix` by deterministic noise, or a `gradient` along an axis.
- `Raster.ts`, `Shapes.ts`: each shape rasterized into sparse 16³ sections; curves sampled four by four per block, so their edges become stairs and slabs.
- `Host.ts`: the Effect UI host. A shape whose props changed is rasterized again alone; the sections it touches are composed again in document order and compared with the last commit; only changed cells go to the platform, once per flush, or with `onWork` in slices the platform asks for (`work`): a shape a row at a time, then section by section. `fire` sends block events to the innermost element that handles them, `move` sends zone events. `Host.test.ts` tests it against a fake platform.
- `Composite.ts`, `Place.ts`: one host made of several, one per vocabulary: each sees only its own elements, under the nearest ancestor of its own, in document order, and commits at the end of the same flush. `Place.ts` is the world's and the scene's vocabularies together, with displays in the place's world unless they name another. `Composite.test.ts` tests the routing, moves and removals, and events on both.
- `minestom.ts`: the Minestom surface and `mount`, which shows a place: the world surface and the scene's (`scene/minestom.ts`, `surface`) under one composite, inside Mount's view Effect. Chunks not loaded yet come from the instance's generator, filled from the composed sections; loaded chunks are patched in their palettes under the chunk's lock, light invalidated once per chunk, one multi-block packet per section. A ring of chunks is loaded around the world, as clients draw a chunk only with its eight neighbors. `lightingChunks` is the chunk supplier to give an instance: Java, so making a chunk never waits for the bundle thread. `slice` has the surface do each commit in slices of that many milliseconds, a task each, so a large render never holds the bundle thread long.
- `Nbt.ts`, `Structure.ts`: an NBT reader and writer in TypeScript; structures from vanilla `.nbt` and Sponge `.schem` (2 and 3), written back as `.schem`; `capture` takes blocks between two corners.
- `Testing.ts`: for Scenes without a server: `blockAt`, `count` and the `at` locator, which finds the element that shows a block so `fire` reaches it.
- `PERF.md`: measurements, the fastest way to write Minestom's chunks, world formats.

## Seeing it

`bun apps/networks/hub/test/world/preview.ts hall` draws the hall into `.dev/world/`: from above and isometric in Bun, and in perspective from its cameras with `@minekube/view` in headless Chrome, from the world stream a client would send for the composed sections (needs Google Chrome and the 26.3 client JAR). `test/world/hall.bench.ts` measures the renderer in Bun. `test/world.e2e.ts` runs on a dev server: a real client clicks a block and sees the view's answer, the surface's cases that need Minestom (`test/world/minestom/checks.ts`) pass, and the bench (`test/world/minestom/bench.ts`) stays within ten times PERF.md's numbers. `test/world/screenshots.ts` takes the preview's views in a real client.

## Builds made by others

A `structure` element places a builder's `.schem` or `.nbt`. Keep the file next to the code with its license in a file of the same name and `.license` (author, source URL, license). Use only builds whose author states a license that allows reuse, such as CC BY or CC0, and credit them as it asks; vanilla's own structure files are Mojang's, under the EULA. Without a license, do not ship it.

## Not yet

- Previews draw blocks only: the displays show in a client's screenshots alone.
- Paper: a `ChunkGenerator` for the first world, batched `setBlockData` with physics off, spread across ticks.
- Baking a world into Polar (PERF.md); `Menu`, a choice in an inventory or dialog.
