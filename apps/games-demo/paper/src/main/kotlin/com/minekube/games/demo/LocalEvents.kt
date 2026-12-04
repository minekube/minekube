package com.minekube.games.demo

@JvmRecord
internal data class LocalDecision(val cancel: Boolean = false, val closeMenu: Boolean = false)

internal object LocalEvents {
    val decision = PacketShape.of(LocalDecision::class.java)
    val schema = mapOf("oneOf" to mapOf(
        "inventory.click" to listOf("menu", "boundItem", "boundCursor"),
        "inventory.drag" to listOf("menu", "boundCursor"),
        "inventory.drop" to listOf("boundItem"),
        "inventory.use" to listOf("boundItem"),
    ).map { (tag, fields) ->
        PacketShape(tag, fields.map { WireField(it, WireValue.boolean) }).schema(tag)
    })
}
