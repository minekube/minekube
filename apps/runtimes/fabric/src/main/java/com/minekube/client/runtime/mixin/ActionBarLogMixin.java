package com.minekube.client.runtime.mixin;

import net.minecraft.network.chat.Component;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Writes what the action bar shows into the client's log, as Minecraft writes chat (`[CHAT]`): a player sees it above
 * the hotbar for a few seconds and the log otherwise has no line of it, so an automated client (`mk client`) and the
 * tests that read its log could not tell what it showed.
 */
@Mixin(targets = "net.minecraft.client.gui.Hud")
abstract class ActionBarLogMixin {
    private static final Logger MINEKUBE$LOGGER = LoggerFactory.getLogger("Minekube");

    @Inject(method = "setOverlayMessage", at = @At("HEAD"))
    private void minekube$logActionBar(Component message, boolean animate, CallbackInfo info) {
        MINEKUBE$LOGGER.info("[ACTION BAR] {}", message.getString());
    }
}
