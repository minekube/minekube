# The hall: design notes for the hub's world

The hub's world is a station hall: the Explorer side of the hub, from which players walk (and shrink) into the
Creator's desk. These notes are what the world renderer (`src/world/`) should build. Step 1 ran on slot 3 as a
generated `World.ts`; screenshots of it, and the critique below, are the starting point.

## The decision

Historic, toned light: one great iron-and-glass barrel vault, a single long nave with a strong vanishing point toward
platform 0. Not a medieval lobby, not every lobby's quartz.

- **Structure:** oxidized and weathered cut copper ribs, copper grates as trusses, clear glass between. Floors of pale
  stone (calcite, polished diorite), smooth basalt or tuff as dark inlay lines along the platforms that lead the eye.
- **Light and time:** permanent golden hour, low warm sun through the glass, long shadows. Interior light from hidden
  sources (shroomlights behind grates, copper bulbs on the ribs), never torches. Time and weather fixed.
- **The departure board is the hero:** black, with warm amber split-flap letters (`Board.ts`), the highest-contrast thing
  in the hall, so it pulls players in first.
- **The brand, not black text:** the orange hexagon logo (`apps/platform/website/src/assets/minekube-logo.png`) and the wordmark,
  in a framed panel on the end wall, not "minekube" in black.
- **Restraint:** big empty floor, few objects, symmetry. Each platform has one sign display and one interaction, nothing
  more. Silence and one ambient loop, if cheap.
- **Contrast with the desk:** the desk world is modern (warm wood desk, matte dark keyboard, a glowing monitor). Walking
  out of a 19th-century hall into a giant modern desk while shrinking is the moment to remember: keep the eras apart.
- **Budget:** structure in blocks; displays only for what changes (board, clock hands, signs).

## Critique of step 1, to fix

1. **Overlapping text:** under the floating key, the action bar hint "Use the key to log in to mk" sat on top of the
   key's own label "log in to mk". Keep one, and check every display for overlap from the arrival and from 3 to 4
   blocks away.
2. **The key blocks the view:** dead center of the nave at eye height, it covered the board and the name on arrival. Put
   it to one side, a ticket counter or kiosk left of the arrival, or have it float low. Arrival frames the vista: vault,
   then logo, then board, then tunnel.
3. **A greenhouse, not a station:** glass from floor to roof on the sides, no platforms, no tracks. Add platform edges
   (a raised stone strip with a yellow line), rails along the dark lines, and solid lower walls (2 to 3 blocks of stone
   or brick, with arched openings or blind arches) under the glass. Ribs smoother: the stair-stepped silhouette reads
   coarse; stairs and slabs along the curve.
4. **Scale:** the nave felt narrow and short. At least 1.5 times wider (a half-width of 21 rather than 14) and longer, so
   the board and the logo are a destination.
5. **The end wall:** flat calcite reads as a blank screen. Structure: a big station clock or an arch, the logo and the
   wordmark in a framed panel, the board at least 3 times larger, with black padding around all its rows (its
   background was shorter than its text: the last row stuck out).
6. **Light:** the sky read overcast and pale, not golden. Time about 12500 (sunset), check the color; if the vanilla sky
   cannot do it, warm the interior with light instead.
7. **Screenshots:** in the user's resolution and FOV (854 by 480 window on a 2x display, FOV 70, fancy graphics,
   render distance 16, as the `26.3` Prism instance has it).

## What step 2 had worked out (not built)

- Cross-section: half-width 21, springing line at ground + 14, vault radius 21 (apex at ground + 35). Length from
  z = 16 to z = -96, the arrival at z = 9.5.
- Two tracks at x = ±8 in pits 2 either side (bed of tuff, gravel ballast, dark oak sleepers every other block, rails
  `rail[shape=north_south]` at ground level), three platforms: the middle one (|x| <= 5) and two side ones. Platform
  edge: smooth stone at |x| = 5 and 11, yellow concrete at |x| = 4 and 12. Dark basalt lines at |x| = 2 on the middle
  platform.
- The tracks enter two tunnels in the end wall, platforms 0 (west) and 1 (east), arched mouths framed in copper, dark
  blackstone boxes behind.
- Side walls: tuff bricks to ground + 5 with a blind arch (polished tuff) in every 8-block bay, a copper string course,
  then glass alternating with copper grates up to the springing line, shroomlights behind a grate ledge at the eave.
- Ribs every 8 blocks with stairs where the curve steps: an inner-edge block whose two neighbours toward the nave are
  open becomes `oxidized_cut_copper_stairs[half=top,facing=east|west]` (corner cut toward the nave), an outer-edge
  block open away from it `half=bottom`, facing the other way. Purlins at every 22.5 degrees.
- End wall: tuff bricks to ground + 5, calcite above with copper pilasters at |x| = 13 and 18; the board above the
  tunnels (from ground + 9.5, scale about 7); the logo panel (copper frame, polished deepslate inside, |x| <= 8,
  ground + 19 to 23) above it; a copper cornice at ground + 28, with a round clock face (radius 4, white with a copper
  rim, hands as block displays turned by the game) at the hub of a fan window: copper spokes every 15 degrees, glass
  between, up to the vault.
- A ticket kiosk left of the arrival (dark oak counter under a copper slab roof, 3 by 3), the login key floating inside
  it, its interaction there.

## Learned the hard way

- **A client draws a chunk only when all 8 chunks around it are loaded.** Load a ring of empty chunks around every
  chunk with blocks, or players walk on blocks they cannot see. The white plane of `World.ts` at c28ce99 has this bug
  at its edges.
- The board's background, a text display's own, came out shorter than its text in `minecraft:uniform`: pad it with
  spaces and a blank line, or put blocks or a block display behind it.
- Changing the shape of the Hub's model across revisions is safe; a view that reads the model wrongly fails three
  times and the game stays off until the next revision.
