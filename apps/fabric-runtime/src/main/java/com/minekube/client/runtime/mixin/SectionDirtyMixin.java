package com.minekube.client.runtime.mixin;

import com.minekube.client.runtime.ChangedSections;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Notes each section the client marks to be drawn again: every block, light and chunk change ends
 * here, for bundles that follow what the client sees.
 */
@Mixin(targets = "net.minecraft.client.renderer.extract.LevelExtractor")
abstract class SectionDirtyMixin {
    @Inject(method = "setSectionDirty(IIIZ)V", at = @At("HEAD"))
    private void minekube$dirty(int x, int y, int z, boolean playerChanged, CallbackInfo info) {
        ChangedSections.INSTANCE.add(x, y, z);
    }
}
