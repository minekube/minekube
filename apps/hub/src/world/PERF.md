# World renderer performance

How the world host writes Minestom 26.3's chunks, what it costs, and where a baked world fits. Numbers come from
`test/world/minestom/bench.ts` (installed by `test/world.bench.ts` on a dev server, Apple M-series, GraalJS JIT warm
unless noted) and `test/world/hall.bench.ts` (Bun). The bench hall is 110,608 blocks in 198 sections over 80 chunks:
a three-block floor of a stone-brick mix, two tuff walls, a smoothed copper vault, and a 10,000-block carpet that swaps.

## Targets and results

| Target | Result |
| --- | --- |
| Initial hall (~100k blocks) as fast as a generator alone | Generating 80 chunks: renderer 12-14 ms, plain column generator 15-19 ms (warm). Cold (first run of a revision): 189 ms vs 88 ms. Rasterize and compose before it: 23-80 ms warm, 550 ms cold in GraalJS; 16-30 ms in Bun. |
| Live change of 10k blocks under one tick of main-thread work | 0 ms on Minestom's tick thread. On the runtime thread: flush (view, diff, raster, compose) 3-7 ms, palette writes under the chunk locks 1.5 ms, 54 multi-block packets 0.1 ms. |
| Re-render with nothing changed < 1 ms | 0.46 ms median on GraalJS (whole flush); 0.03 ms in Bun. The host gets no calls: equal props are skipped, `h.lazy` skips the subtree. |

## Ways to change many blocks in loaded chunks (10k blocks, 54 sections, median of 6)

| Way | Time |
| --- | --- |
| `Instance.setBlock` per block | 18-23 ms, 10k `BlockChangePacket`s, placement rules, neighbor updates, one event each |
| `AbsoluteBlockBatch.apply` | 60-120 ms until its callback (async on the batch pool), then multi-block packets |
| `Chunk.setBlock` under the chunk's write lock, light invalidation frozen, then once per section | 2-3 ms, packets still to send |
| Renderer: `Palette.set` under the chunk's write lock, one `Chunk.setBlock` per chunk, per-section light invalidation, one `MultiBlockChangePacket` per section | 1.5 ms writes + 0.1 ms packets |

What the renderer does per commit (`minestom.ts`, `writeChunk` and `sendChunk`), and why each step:

- Changed sections arrive already diffed (the host composes each touched section in document order and compares it with
  the last commit), so only changed cells are written.
- Writes go straight into `section.blockPalette()` under `chunk.lockWriteLock()`, the same lock `ChunkBatch` takes, so
  the tick thread never reads a half-written section. Blocks with a block entity or handler go through `Chunk.setBlock`
  so the chunk keeps the entity for its packet.
- One `Chunk.setBlock` per chunk with the block now there: `LightingChunk` forgets its sky occlusion, invalidates its 3x3
  neighbors' light, and restarts the resend delay. `invalidateNeighborsSection` for every other changed section. Light
  is then computed by Minestom's own engine and sent after `SEND_LIGHT_AFTER_BLOCK_PLACEMENT_DELAY` ticks, as for any
  block placement.
- Heightmaps refreshed from the highest changed section down, packet caches invalidated (`chunk.invalidate()`).
- One `MultiBlockChangePacket` per changed section to the chunk's viewers, entries `stateId << 12 | x << 8 | z << 4 | y`.
- Unloaded chunks are not touched: the instance's generator (the surface installs it) fills them from the composed
  sections when they load, palette by palette (`GeneratorImpl$SectionModifierImpl.genSection().blocks()`), and the
  surface loads the chunks the world reaches plus a ring of one around them (a client draws a chunk only when its eight
  neighbors are loaded).
- Everything runs on the Minekube runtime's thread, not Minestom's tick thread: a 10k change never stalls a tick, and
  one commit is applied atomically per chunk (no tear inside a chunk; chunks of one commit may show a tick apart).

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

## Not measured yet

- Light after a live change on a real client (the e2e checks blocks and clicks; light correctness is by construction).
- Time for players to see a 10k change (54 multi-block packets).
