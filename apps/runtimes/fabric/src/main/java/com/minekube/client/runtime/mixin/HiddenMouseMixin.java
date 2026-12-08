package com.minekube.client.runtime.mixin;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Leaves the mouse alone when `MINEKUBE_HIDE_WINDOW=1`. Grabbing and releasing the mouse warps the
 * system cursor to the window's centre and switches relative mouse mode, even for a hidden window, so
 * every automated client that joined a world or closed a screen moved the cursor of the person at the
 * computer. Automated clients are driven through the client's API, never through the mouse.
 */
@Mixin(targets = "com.mojang.blaze3d.platform.InputConstants")
abstract class HiddenMouseMixin {
    private static boolean minekube$hidden() {
        return "1".equals(System.getenv("MINEKUBE_HIDE_WINDOW"));
    }

    @Inject(method = "grabMouse", at = @At("HEAD"), cancellable = true)
    private static void minekube$grab(CallbackInfo info) {
        if (minekube$hidden()) info.cancel();
    }

    @Inject(method = "releaseMouse", at = @At("HEAD"), cancellable = true)
    private static void minekube$release(CallbackInfo info) {
        if (minekube$hidden()) info.cancel();
    }
}
