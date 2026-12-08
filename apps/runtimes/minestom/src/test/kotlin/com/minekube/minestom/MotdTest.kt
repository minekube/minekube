package com.minekube.minestom

import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer
import java.util.Properties
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class MotdTest {
    private fun settings(vararg entries: Pair<String, String>) = Properties().apply { entries.forEach { (key, value) -> setProperty(key, value) } }

    @Test
    fun `a server answers pings with the motd of server-properties, its section codes as Paper reads them`() {
        assertEquals(Component.text("hub · main"), Minekube.motdOf(settings("motd" to "hub · main")))
        val colored = checkNotNull(Minekube.motdOf(settings("motd" to "§ahub")))
        assertEquals("hub", PlainTextComponentSerializer.plainText().serialize(colored))
        assertEquals(NamedTextColor.GREEN, colored.color())
    }

    @Test
    fun `without a motd it leaves Minestom's own answer`() {
        assertNull(Minekube.motdOf(settings()))
        assertNull(Minekube.motdOf(settings("motd" to "")))
    }
}
