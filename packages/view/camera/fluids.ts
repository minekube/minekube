import type * as World from "../src/World.ts";

// Fluids as the client's `FluidRenderer.tesselate` sees them: which faces show, the heights of the
// four corners, which way it flows, its tint and light. It follows `tesselate` with the client's own
// code: its private helpers through reflection, the two that take a float (which a reflective call
// cannot pass from here) written out as they are. The browser builds the faces from it (`src/Fluid.ts`).

const FluidRenderer = Java.type("net.minecraft.client.renderer.block.FluidRenderer");
const Direction = Java.type("net.minecraft.core.Direction");
const HalfTransparentBlock = Java.type("net.minecraft.world.level.block.HalfTransparentBlock");
const LeavesBlock = Java.type("net.minecraft.world.level.block.LeavesBlock");
const Mth = Java.type("net.minecraft.util.Mth");
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const Shapes = Java.type("net.minecraft.world.phys.shapes.Shapes");

interface Method {
  getName(): string;
  getParameterCount(): number;
  setAccessible(on: boolean): void;
  invoke(target: unknown, ...args: Array<unknown>): unknown;
}
/** A method the client keeps private, by its name and number of parameters. */
const declared = (name: string, parameters: number) => {
  const found = [...(FluidRenderer.class as unknown as { getDeclaredMethods(): Array<Method> }).getDeclaredMethods()]
    .find((method) => method.getName() === name && method.getParameterCount() === parameters);
  if (found === undefined) throw new Error(`FluidRenderer.${name} with ${parameters} parameters is missing`);
  found.setAccessible(true);
  return found;
};
const getHeight = declared("getHeight", 5);
const getLightCoords = declared("getLightCoords", 2);

/** Bytes per fluid block in `World.Section.fluids`. */
export const size = 40;

type Level = $net.minecraft.client.multiplayer.ClientLevel;
type State = $net.minecraft.world.level.block.state.BlockState;
type Direction = $net.minecraft.core.Direction;

const f = Math.fround;

/** `FluidRenderer.isFaceOccludedByState`: whether `state` next to the fluid hides its face toward it, at `height`. */
const occluded = (direction: Direction, height: number, state: State) => {
  const occluder = state.getFaceOcclusionShape(direction.getOpposite());
  if (occluder === Shapes.empty()) return false;
  if (occluder === Shapes.block()) return direction !== Direction.UP || height === 1;
  return Shapes.blockOccludes(Shapes.box(0, 0, 0, 1, height, 1), occluder, direction);
};

/** `FluidRenderer.addWeightedHeight`, in floats. */
const addWeightedHeight = (weighted: [number, number], height: number) => {
  if (height >= f(0.8)) {
    weighted[0] = f(weighted[0] + f(height * 10));
    weighted[1] = f(weighted[1] + 10);
  } else if (height >= 0) {
    weighted[0] = f(weighted[0] + height);
    weighted[1] = f(weighted[1] + 1);
  }
};

export interface Fluids {
  /** What the browser needs once about a block state's fluid: its sprites and section layer; undefined without one. */
  readonly facts: (state: State) => World.FluidFacts | undefined;
  /** Writes the fluid of the block at `pos` (section index `index`) to `out` at `offset`; false when no face of it shows. */
  readonly write: (level: Level, pos: $net.minecraft.core.BlockPos, state: State, index: number, out: DataView, offset: number) => boolean;
}

export const make = (minecraft: $net.minecraft.client.Minecraft): Fluids => {
  // Made when used: the models change with each resource reload.
  const renderer = () => new FluidRenderer(minecraft.getModelManager().getFluidStateModelSet());
  const name = (material: $net.minecraft.client.resources.model.sprite.Material$Baked | null) =>
    material === null ? null : String(material.sprite().contents().name());
  const facts = (state: State): World.FluidFacts | undefined => {
    const fluid = state.getFluidState();
    if (fluid.isEmpty()) return undefined;
    const model = minecraft.getModelManager().getFluidStateModelSet().get(fluid);
    return { layer: String(model.layer().name()), still: name(model.stillMaterial())!, flowing: name(model.flowingMaterial())!, overlay: name(model.overlayMaterial()) };
  };

  const neighbor = new BlockPos.MutableBlockPos();
  const write = (level: Level, pos: $net.minecraft.core.BlockPos, state: State, index: number, out: DataView, offset: number) => {
    const fluid = state.getFluidState();
    const type = fluid.getType();
    const fluids = renderer();
    const around = [Direction.DOWN, Direction.UP, Direction.NORTH, Direction.SOUTH, Direction.WEST, Direction.EAST].map((direction) => {
      const neighborState = level.getBlockState(neighbor.setWithOffset(pos, direction));
      return { direction, state: neighborState, fluid: neighborState.getFluidState() };
    });
    const [down, up, north, south, west, east] = around as [(typeof around)[number], (typeof around)[number], (typeof around)[number], (typeof around)[number], (typeof around)[number], (typeof around)[number]];
    const renderUp = !up.fluid.getType().isSame(type);
    const renderDown = FluidRenderer.shouldRenderFace(fluid, state, Direction.DOWN, down.fluid) && !occluded(Direction.DOWN, f(0.8888889), down.state);
    const sides = [north, south, west, east].map((side) => FluidRenderer.shouldRenderFace(fluid, state, side.direction, side.fluid));
    if (!renderUp && !renderDown && !sides.some((shows) => shows)) return false;

    const model = minecraft.getModelManager().getFluidStateModelSet().get(fluid);
    const tintSource = model.tintSource();
    const tint = tintSource === null ? -1 : tintSource.colorInWorld(state, level, pos);
    const height = (at: $net.minecraft.core.BlockPos, atState: State) => getHeight.invoke(fluids, level, type, at, atState, atState.getFluidState()) as number;
    const self = height(pos, state);
    let northWest = 1, southWest = 1, southEast = 1, northEast = 1;
    if (self < 1) {
      const heightNorth = height(pos.north(), north.state), heightSouth = height(pos.south(), south.state);
      const heightEast = height(pos.east(), east.state), heightWest = height(pos.west(), west.state);
      // `calculateAverageHeight(heightSelf, height2, height1, cornerPos)`.
      const average = (height2: number, height1: number, corner: $net.minecraft.core.BlockPos) => {
        if (height1 >= 1 || height2 >= 1) return 1;
        const weighted: [number, number] = [0, 0];
        if (height1 > 0 || height2 > 0) {
          const heightCorner = height(corner, level.getBlockState(corner));
          if (heightCorner >= 1) return 1;
          addWeightedHeight(weighted, heightCorner);
        }
        addWeightedHeight(weighted, self);
        addWeightedHeight(weighted, height1);
        addWeightedHeight(weighted, height2);
        return f(weighted[0] / weighted[1]);
      };
      northEast = average(heightNorth, heightEast, pos.north().east());
      northWest = average(heightNorth, heightWest, pos.north().west());
      southEast = average(heightSouth, heightEast, pos.south().east());
      southWest = average(heightSouth, heightWest, pos.south().west());
    }
    const top = renderUp && !occluded(Direction.UP, Math.min(Math.min(northWest, southWest), Math.min(southEast, northEast)), up.state);
    // The sides take the corner heights the top lowered.
    const lowered = (value: number) => (top ? f(value - f(0.001)) : value);
    const corners = { north: [lowered(northWest), lowered(northEast)], south: [lowered(southEast), lowered(southWest)], west: [lowered(southWest), lowered(northWest)], east: [lowered(northEast), lowered(southEast)] };
    let faces = (renderDown ? 1 : 0) | (top ? 2 : 0);
    let flags = 0;
    [north, south, west, east].forEach((side, at) => {
      const [h0, h1] = [corners.north, corners.south, corners.west, corners.east][at]!;
      if (!sides[at] || occluded(side.direction, Math.max(h0!, h1!), side.state)) return;
      faces |= 4 << at;
      const block = side.state.getBlock();
      if (model.overlayMaterial() !== null && (block instanceof HalfTransparentBlock || block instanceof LeavesBlock)) flags |= 4 << at;
    });
    if (faces === 0) return false;

    let s = 0, c = 0;
    if (top) {
      const flow = fluid.getFlow(level, pos);
      if (flow.x !== 0 || flow.z !== 0) {
        flags |= 1;
        const angle = f(f(Mth.atan2(flow.z, flow.x)) - f(Math.PI / 2));
        s = f(Mth.sin(angle) * 0.25);
        c = f(Mth.cos(angle) * 0.25);
      }
      if (fluid.shouldRenderBackwardUpFace(level, pos.above())) flags |= 2;
    }
    out.setUint16(offset, index, true);
    out.setUint8(offset + 2, faces);
    out.setUint8(offset + 3, flags);
    out.setFloat32(offset + 4, northWest, true);
    out.setFloat32(offset + 8, southWest, true);
    out.setFloat32(offset + 12, southEast, true);
    out.setFloat32(offset + 16, northEast, true);
    out.setFloat32(offset + 20, s, true);
    out.setFloat32(offset + 24, c, true);
    out.setUint32(offset + 28, tint >>> 0, true);
    out.setUint32(offset + 32, (getLightCoords.invoke(fluids, level, pos) as number) >>> 0, true);
    out.setUint32(offset + 36, (getLightCoords.invoke(fluids, level, pos.below()) as number) >>> 0, true);
    return true;
  };
  return { facts, write };
};
