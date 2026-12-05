import type * as Environment from "../src/Environment.ts";

// The sky as the client draws it this frame (`SkyRenderState`, filled by `SkyRenderer.extractRenderState`),
// and whether it draws one at all (`LevelRenderer.addSkyPass`). The browser draws it (`src/Sky.ts`).

const FogType = Java.type("net.minecraft.world.level.material.FogType");
const Skybox = Java.type("net.minecraft.world.level.dimension.DimensionType$Skybox");

export const sky = (minecraft: $net.minecraft.client.Minecraft): Environment.Sky => {
  const level = minecraft.gameRenderer.gameRenderState().levelRenderState;
  const state = level.skyRenderState;
  const camera = level.cameraRenderState;
  const hidden = minecraft.gui.hud.getBossOverlay().shouldCreateWorldFog()
    || camera.fogType === FogType.POWDER_SNOW || camera.fogType === FogType.LAVA
    || camera.entityRenderState.doesMobEffectBlockSky;
  const overworld = state.skybox === Skybox.OVERWORLD;
  const sunrise = state.sunriseAndSunsetColor;
  const color = state.skyColor;
  return {
    skybox: hidden ? "NONE" : String(state.skybox.name()),
    sunAngle: overworld ? state.sunAngle : 0,
    moonAngle: overworld ? state.moonAngle : 0,
    starAngle: overworld ? state.starAngle : 0,
    rainBrightness: overworld ? state.rainBrightness : 1,
    starBrightness: overworld ? state.starBrightness : 0,
    sunriseColor: overworld && sunrise !== null ? [sunrise.x(), sunrise.y(), sunrise.z(), sunrise.w()] : [0, 0, 0, 0],
    moon: `moon/${String(state.moonPhase.getSerializedName())}`,
    skyColor: overworld && color !== null ? [color.x(), color.y(), color.z()] : [0, 0, 0],
    darkDisc: overworld && state.shouldRenderDarkDisc,
    endFlash: state.skybox === Skybox.END ? [state.endFlashIntensity, state.endFlashXAngle, state.endFlashYAngle] : [0, 0, 0],
  };
};

/** What the client draws clouds from this frame (`LevelRenderer.prepareTranslucents`), and whether it draws any. */
export const clouds = (minecraft: $net.minecraft.client.Minecraft): Environment.Clouds => {
  const level = minecraft.gameRenderer.gameRenderState().levelRenderState;
  const color = level.cloudColor;
  const status = String(minecraft.options.getCloudStatus().name());
  return {
    color: color >>> 0,
    height: level.cloudHeight,
    status: (color >>> 24) === 0 ? "OFF" : status,
    range: minecraft.options.cloudRange().get() as unknown as number,
  };
};
