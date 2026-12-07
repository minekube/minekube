package com.minekube.client.runtime.mixin;

import net.minecraft.network.DisconnectionDetails;
import net.minecraft.network.chat.contents.TranslatableContents;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Writes why the client lost its connection into its log, in the login phase too, where Minecraft shows the reason
 * on a screen only: an automated client (`mk client`) has nobody to read that screen, and a refused join, as a relay
 * that turns a player away, otherwise leaves no line at all. The client's own quit is only a debug line.
 */
@Mixin(targets = {
    "net.minecraft.client.multiplayer.ClientHandshakePacketListenerImpl",
    "net.minecraft.client.multiplayer.ClientCommonPacketListenerImpl",
})
abstract class DisconnectLogMixin {
    private static final Logger MINEKUBE$LOGGER = LoggerFactory.getLogger("Minekube");

    @Inject(method = "onDisconnect", at = @At("HEAD"))
    private void minekube$logDisconnect(DisconnectionDetails details, CallbackInfo info) {
        String reason = details.reason().getString();
        if (details.reason().getContents() instanceof TranslatableContents translatable && translatable.getKey().equals("multiplayer.status.quitting")) {
            MINEKUBE$LOGGER.debug("Disconnected: {}", reason);
        } else {
            MINEKUBE$LOGGER.info("Disconnected: {}", reason);
        }
    }
}
