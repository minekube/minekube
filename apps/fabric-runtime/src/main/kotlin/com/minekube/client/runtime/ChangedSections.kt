package com.minekube.client.runtime

import net.minecraft.core.SectionPos

/**
 * The sections the client marked to be drawn again since the last client tick, each once. Bundles
 * get them at the end of each tick (`ClientHost.onSectionsChanged`), when the world reflects the
 * change: a stream of what the client sees, or a recording of it.
 */
object ChangedSections {
    private var changed = LinkedHashSet<Long>()

    @Synchronized
    fun add(x: Int, y: Int, z: Int) {
        changed.add(SectionPos.asLong(x, y, z))
    }

    /** The sections as `x, y, z` triples, and none left. */
    @Synchronized
    internal fun drain(): IntArray {
        val sections = IntArray(changed.size * 3)
        changed.forEachIndexed { index, section ->
            sections[index * 3] = SectionPos.x(section)
            sections[index * 3 + 1] = SectionPos.y(section)
            sections[index * 3 + 2] = SectionPos.z(section)
        }
        changed = LinkedHashSet()
        return sections
    }
}
