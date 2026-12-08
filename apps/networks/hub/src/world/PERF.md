# World renderer performance

How the world host writes Minestom 26.3's chunks, what it costs, and where a baked world fits. Numbers come from
`test/world/minestom/bench.ts` (which `test/world.e2e.ts` installs on a dev server and holds to about ten times these
numbers; Apple M-series, GraalJS JIT warm unless noted) and `test/world/hall.bench.ts` (Bun).

The server must run on GraalVM: `mk server` in a checkout takes `java` from the PATH, and on a JDK without Graal's
compiler GraalJS only interprets, 10 to 50 times slower (a 10k swap's flush 116 ms, the first hall's mount 1.4 s).
Give it `--java` with Oracle GraalVM 25 when the PATH has another JDK. The bench hall is 110,608 blocks in 198 sections over 80 chunks:
a three-block floor of a stone-brick mix, two tuff walls, a smoothed copper vault, and a 10,000-block carpet that swaps.

## Targets and results

| Target | Result |
| --- | --- |
| Initial hall (~100k blocks) as fast as a generator alone | Generating 80 chunks: renderer 12-14 ms, plain column generator 15-19 ms (warm). Cold (first run of a revision): 189 ms vs 88 ms. Rasterize and compose before it: 23-80 ms warm, 550 ms cold in GraalJS; 16-30 ms in Bun. |
| Live change of 10k blocks under one tick of main-thread work | On the runtime thread: flush (view, diff, raster, compose) 3-7 ms, palette writes under the chunk locks 1.5-6 ms, 54 multi-block packets 0.1-0.3 ms. Minestom's ticks around the swap, by `ServerTickMonitorEvent`: longest 1-10 ms per round (median 4.6 ms on a loaded machine), against a 50 ms budget; a tick that reaches a chunk while its lock is held waits for that chunk only. |
| Re-render with nothing changed < 1 ms | 0.46 ms median on GraalJS (whole flush); 0.03 ms in Bun. The host gets no calls: equal props are skipped, `h.lazy` skips the subtree. |

## Ways to change many blocks in loaded chunks (10k blocks, 54 sections, median of 6)

| Way | Time |
| --- | --- |
| `Instance.setBlock` per block | 18-23 ms, 10k `BlockChangePacket`s, placement rules, neighbor updates, one event each |
| `AbsoluteBlockBatch.apply` | 60-120 ms until its callback (async on the batch pool), then multi-block packets |
| `Chunk.setBlock` under the chunk's write lock, light invalidation frozen, then once per section | 2-3 ms, packets still to send |
| Renderer: `Palette.set` under the chunk's write lock, one `Chunk.setBlock` per chunk, per-section light invalidation, one `MultiBlockChangePacket` per section | 1.5-6 ms writes (6 with the block-entity check and per-column heightmaps, on a loaded machine) + 0.1-0.3 ms packets |

What the renderer does per commit (`minestom.ts`, `writeChunk` and `sendChunk`), and why each step:

- Changed sections arrive already diffed (the host composes each touched section in document order and compares it with
  the last commit), so only changed cells are written.
- Writes go straight into `section.blockPalette()` under `chunk.lockWriteLock()`, the same lock `ChunkBatch` takes, so
  the tick thread never reads a half-written section. Where the new block or the one it replaces has a block entity, a
  handler or NBT, the write goes through `Chunk.setBlock`, so the chunk adds or drops the entity it keeps beside the
  palette (a palette write would leave a chest's entity behind stone).
- One `Chunk.setBlock` per chunk with the block now there: `LightingChunk` forgets its sky occlusion, invalidates its 3x3
  neighbors' light, and restarts the resend delay. `invalidateNeighborsSection` for every other changed section. Light
  is then computed by Minestom's own engine and sent after `SEND_LIGHT_AFTER_BLOCK_PLACEMENT_DELAY` ticks, as for any
  block placement.
- Heightmaps refreshed per changed column, `refresh(x, z, startY)` from the higher of its old height and its highest
  change (`refresh(int)` only fills a heightmap that was never computed: on a loaded chunk it does nothing), and packet
  caches invalidated (`chunk.invalidate()`).
- Sections outside the instance's dimension are dropped, and chunks are written one by one: a chunk that refuses a write
  is logged and keeps no other chunk of the commit from its blocks.
- One `MultiBlockChangePacket` per changed section to the chunk's viewers, entries `stateId << 12 | x << 8 | z << 4 | y`.
- Unloaded chunks are not touched: the surface's generator fills them from the composed sections when they load,
  palette by palette (`GeneratorImpl$SectionModifierImpl.genSection().blocks()`), drawn over what the instance's own
  generator makes, which it runs first and reads back as the base a removed shape restores. The surface remembers which
  composed section it generated each section from; a chunk generated before a commit and loaded after it gets the
  difference on `InstanceChunkLoadEvent`, and a chunk made without the surface's generator (the runtime skips a call
  the bundle thread did not start before it made no progress for a second, or within 30 s) gets all of its sections there. It loads the
  chunks the world reaches plus a ring of one around them (a client draws a chunk only when its eight neighbors are
  loaded), asking again for one that fails, unless the game loads its own (`load: false`, as the hub does).
- Making a chunk never waits for the bundle thread: `lightingChunks` is `LightingChunk`'s Java constructor as the
  instance's `ChunkSupplier`. A JS function there is called on the bundle thread, which a large first render keeps busy
  for seconds on a small server; the runtime fails such a call after a second, and Minestom leaves the chunk unloaded.
- Commits run on the Minekube runtime's thread, not Minestom's tick thread, and one commit is applied atomically per
  chunk (no tear inside a chunk; chunks of one commit may show a tick apart).
- With `slice` (the hub: 40 ms), a commit only queues its work and the surface does it in slices of about that long,
  each its own task on the runtime's thread (a timer of no delay: `Effect.yieldNow` would not give the thread back):
  shapes a row at a time (`Shapes.rasterizing`), then sections in key order, each written once composed. Joins, events
  and the game's own timers run between slices, and a section not reached yet shows what it showed before. The hub's
  first render on one CPU, in the runtime's image under Docker `--cpus=1`: slices of 30-50 ms of the thread's CPU
  time, 80-115 ms of wall time while the JIT compiler and GC take the CPU, and the hall whole 11-13 s after the bundle
  installed. The longest tasks left are the mount's own, cold code once, about 400 ms each (the hall shows a part a
  task, `kit/Reveal.ts`). Built at once, the first render was one task of 8-18 s.
- A render for something else builds none of the hall's parts again: each is an `h.lazy` called in the hall's own
  render, which counts the parts it shows in its model. Called in a headless child's `view` instead, the parts ran
  after the hall's render had dropped what `h.lazy` kept, so each turn of the board's flaps (60 ms apart while they
  turn) and each clock tick built the whole hall again: 11-23 ms a flap warm on an M-series Mac, tasks of 90-150 ms
  between the slices on staging's first seconds. Now a flap is under 10 ms cold.
- A solid box of one block is written as whole sections where it covers them (`Raster.Writer.fill`, shared arrays),
  composed with one `set`, and a section made one block whose palette has that block already is not written at all
  (`palette.singleValue()`); one that has another block without a block entity is one `palette.fill`. The hub's
  cleared site, 830k blocks of air, costs next to nothing where the air is there already.
- Its listeners are on the instance's event node, never the server's: a world in one instance holds up no other.
  Moves, chunk loads and players leaving are queued to the runtime's thread (a `Consumer`) and the event goes on; only
  clicks and breaks, which the view may cancel, wait for it.

## Compared with FAWE

FAWE on Paper does the same things for the same reasons: it queues edits per chunk, writes straight into the sections'
paletted containers through NMS instead of `World.setBlock` (no physics, no neighbor updates, no per-block events),
relights in bulk afterwards, and sends one packet per section or chunk. The renderer's differences: its edits are
already a diff (FAWE writes what the operation names, changed or not), and it never writes a full chunk packet for a
live change. Minestom keeps the light engine, so the renderer invalidates rather than relights itself.

## World formats: what a game's map is baked into

Games declare maps in code; the renderer composes them into palette sections. A format is only a cache of that
composition (skip rasterizing at boot, carry precomputed light) or an interchange with other tools.

| Format | For | Notes |
| --- | --- | --- |
| Anvil (`.mca` region files) | Interchange with vanilla, Paper and every editor | Minestom's built-in `AnvilLoader` reads and writes it. 32x32-chunk regions, each chunk zlib NBT; large and slow to load (Polar's README: 9.7 s and 9.7 MB per region vs 0.6 s and 5.9 MB). |
| Polar (hollow-cube/polar, MIT) | Minestom games | One file, whole world in memory, zstd or uncompressed; sections as palettes of `minecraft:block[...]` strings plus packed indices, biomes, block entities, optional light, heightmaps. Only for worlds that fit in memory, no random chunk access; game maps do. Needs the `polar` library on the Minestom runtime's classpath. |
| Slime (Hypixel; Advanced Slime Paper) | Paper fleets of small worlds | Single zstd file per world, but needs a Paper fork (ASP) to load; no first-class Minestom loader. |
| Sponge `.schem` v3 / vanilla structure `.nbt` | Pieces, not worlds | `Structure.ts` reads both and writes `.schem`; the `structure` element places them. |

Pick: **Polar** for baked Minestom maps. Its section layout is the renderer's (palette strings plus indices per 16^3
section), so baking is a straight write from the composed sections with no NBT per chunk; it loads a lobby-sized world in
milliseconds and can carry light so a baked world needs no relight. Anvil stays the export for Paper and editors. Until
the runtime ships the Polar loader, the renderer's own generator is the loader: it already makes chunks as fast as a
plain generator, so a code-declared map needs no baked file to start fast.

## Paper, later

The same host serves Paper: the initial world from a `ChunkGenerator` filling `ChunkData` from the composed sections, and
live changes as batched `Block.setBlockData(data, false)` (physics off) on the main thread, spread across ticks by chunk
with a per-tick budget, or NMS-free section writes if Paper ever exposes them. A Paper adapter must not tear: apply one
commit's chunks within one tick when they fit the budget, else hold the next commit until the previous one is out.

## Later

- Owners as 16-bit indexes into a table of elements instead of 32-bit node ids: half the memory per composed section.
- `BlockId` from `@minekube/minecraft-types` rather than Minestom's block list, before the Paper adapter.

## Not measured yet

- Light after a live change on a real client (the e2e checks blocks and clicks; light correctness is by construction).
- Time for players to see a 10k change (54 multi-block packets).
