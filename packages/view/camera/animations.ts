import { Array } from "effect";
import * as World from "../src/World.ts";
import { classOf, field, instance, number } from "./jdk.ts";

// Where the client's animated textures are. Every animated sprite of an atlas starts at its first
// frame when the atlas loads and moves one step each time the client ticks its textures (once in a
// frame that advances game time, and only while the level runs normally: not while ticks are
// frozen or the game is paused). That count is not a clock the browser could follow, so the
// camera watches it: where each animated sprite is (`Animations`, once and after a reload), then
// the count of texture ticks since and how fast it goes (`Animate`), only when it strays from that.

const TextureAtlas = Java.type("net.minecraft.client.renderer.texture.TextureAtlas");
const AnimationState = Java.type("net.minecraft.client.renderer.texture.SpriteContents$AnimationState");
const SpriteContents = Java.type("net.minecraft.client.renderer.texture.SpriteContents");
const List = Java.type("java.util.List");
const JavaMap = Java.type("java.util.Map");
const TextureAtlasSprite = Java.type("net.minecraft.client.renderer.texture.TextureAtlasSprite");

const statesOf = field(TextureAtlas, "animatedTexturesStates");
const stateFrame = field(AnimationState, "frame");
const stateSubFrame = field(AnimationState, "subFrame");
const stateInfo = field(AnimationState, "animationInfo");
const spritesOf = field(TextureAtlas, "texturesByName");
const contentsAnimation = field(SpriteContents, "animatedTexture");

/** Milliseconds over which the camera measures how fast textures tick. */
const window = 1000;
/** Without a texture tick for this long, textures stand still. */
const still = 200;

export interface Animations {
  /** The frames to send now, at client time `now`. */
  readonly tick: (now: number) => ReadonlyArray<World.Frame>;
  /** Starts over: the browser forgot the world, so where the sprites are goes out again. */
  readonly clear: () => void;
}

export const make = (minecraft: $net.minecraft.client.Minecraft): Animations => {
  const atlases = [TextureAtlas.LOCATION_BLOCKS, TextureAtlas.LOCATION_ITEMS];
  /** The states the phases were read from: a reload makes new ones. */
  let seen: ReadonlyArray<unknown> = [];
  /** Texture ticks counted since the camera started, by watching `reference` move through its cycle. */
  let ticks = 0;
  let reference: { state: unknown; times: ReadonlyArray<number>; cycle: number; at: number } | undefined;
  let sent: World.Animate | undefined;
  let history: Array<readonly [time: number, ticks: number]> = [];
  let lastTicks = 0;
  /** When the count last moved: between camera looks the client may not have drawn a frame yet. */
  let moved = 0;

  /** Sprite names by their animation (`AnimatedTexture`), which a state and its sprite share. */
  const names = new Map<unknown, string>();
  const statesNow = () => Array.flatMap(atlases, (location) => {
    const atlas = minecraft.getTextureManager().getTexture(location);
    return atlas instanceof TextureAtlas ? [...instance(List, statesOf.get(atlas), "TextureAtlas.animatedTexturesStates")] : [];
  });
  const readNames = () => {
    names.clear();
    for (const location of atlases) {
      const atlas = minecraft.getTextureManager().getTexture(location);
      if (!(atlas instanceof TextureAtlas)) continue;
      for (const value of instance(JavaMap, spritesOf.get(atlas), "TextureAtlas.texturesByName").values()) {
        const sprite = instance(TextureAtlasSprite, value, "a sprite of TextureAtlas.texturesByName");
        const animation = contentsAnimation.get(sprite.contents());
        if (animation !== null) names.set(animation, String(sprite.contents().name()));
      }
    }
  };
  /** Frame durations of a state, in texture ticks. */
  const timesOf = (state: unknown) => {
    const info = stateInfo.get(state);
    const frames = instance(List, field(classOf(info), "frames").get(info), "AnimatedTexture.frames");
    return Array.map([...frames], (frame) => number(field(classOf(frame), "time").get(frame), "FrameInfo.time"));
  };
  const position = (state: unknown, times: ReadonlyArray<number>) => {
    const frame = number(stateFrame.get(state), "AnimationState.frame");
    return Array.reduce(times.slice(0, frame), 0, (sum, time) => sum + time) + number(stateSubFrame.get(state), "AnimationState.subFrame");
  };

  return {
    tick: (now) => {
      const out: Array<World.Frame> = [];
      const states = statesNow();
      if (reference !== undefined) {
        const at = position(reference.state, reference.times);
        ticks += (((at - reference.at) % reference.cycle) + reference.cycle) % reference.cycle;
        reference.at = at;
      }
      if (states.length !== seen.length || Array.some(states, (state, index) => state !== seen[index])) {
        seen = states;
        readNames();
        const timed = Array.map(states, (state) => ({ state, times: timesOf(state) }));
        const length = (times: ReadonlyArray<number>) => Array.reduce(times, 0, (sum, time) => sum + time);
        let longest: (typeof timed)[number] | undefined;
        for (const next of timed) if (longest === undefined || length(next.times) > length(longest.times)) longest = next;
        reference = longest === undefined ? undefined : { ...longest, cycle: length(longest.times), at: position(longest.state, longest.times) };
        out.push(World.Animations.make({
          tick: ticks,
          sprites: Array.flatMap(states, (state) => {
            const name = names.get(stateInfo.get(state));
            return name === undefined ? [] : [[name, number(stateFrame.get(state), "AnimationState.frame"), number(stateSubFrame.get(state), "AnimationState.subFrame")] as const];
          }),
        }));
        sent = undefined;
      }
      // How fast textures tick (once in a frame that runs at least one game tick: up to 20 times a
      // second, fewer when the client draws fewer frames); the browser goes on at that rate until
      // told otherwise. Standing still, it hears of every tick, so a stopped picture is exact.
      if (ticks !== lastTicks) moved = now;
      lastTicks = ticks;
      history.push([now, ticks]);
      history = Array.filter(history, ([time]) => time >= now - window);
      const [firstTime, firstTicks] = history[0];
      const rate = now - moved >= still || now === firstTime ? 0 : (ticks - firstTicks) / (now - firstTime);
      const expected = sent === undefined ? undefined : sent.tick + (now - sent.time) * sent.rate;
      if (sent === undefined || expected === undefined || Math.abs(ticks - expected) > (sent.rate === 0 ? 0 : 1.5) || (rate === 0) !== (sent.rate === 0)) {
        sent = World.Animate.make({ tick: ticks, time: now, rate });
        out.push(sent);
      }
      return out;
    },
    clear: () => {
      seen = [];
    },
  };
};
