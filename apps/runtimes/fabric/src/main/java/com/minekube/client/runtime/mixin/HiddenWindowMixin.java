package com.minekube.client.runtime.mixin;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArg;

/**
 * Creates the window hidden when `MINEKUBE_HIDE_WINDOW=1`, so automated clients never flash on screen.
 * The client keeps ticking and rendering into its framebuffer without a visible window.
 */
@Mixin(targets = "com.mojang.blaze3d.platform.Window")
abstract class HiddenWindowMixin {
    /** SDL3's `SDL_WINDOW_HIDDEN`. */
    private static final long SDL_WINDOW_HIDDEN = 0x8L;

    @ModifyArg(
        method = "createWindow",
        at = @At(value = "INVOKE", target = "Lcom/mojang/renderpearl/api/device/GpuBackend;createWindow(Ljava/lang/String;IIJ)J"),
        index = 3
    )
    private long minekube$hidden(long flags) {
        return "1".equals(System.getenv("MINEKUBE_HIDE_WINDOW")) ? flags | SDL_WINDOW_HIDDEN : flags;
    }
}
