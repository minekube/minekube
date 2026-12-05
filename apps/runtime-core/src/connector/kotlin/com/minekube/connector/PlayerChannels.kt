package com.minekube.connector

import io.netty.channel.Channel
import io.netty.channel.DefaultChannelPipeline
import io.netty.channel.local.LocalChannel
import io.netty.channel.local.LocalServerChannel
import java.net.InetSocketAddress
import java.net.SocketAddress

// Local Netty channels for players that came through the connector. The platform's own channel initializer
// runs on them as on a TCP connection; the only difference it can see is the address, which is the
// player's, from the relay's preamble. Taken from Connect's injection (`ChannelWrapper`,
// `LocalServerChannelWrapper`), which took it from Geyser and Floodgate.

/** The client end of a session, which the connector opens toward the platform. */
internal class SessionChannel(val client: InetSocketAddress) : LocalChannel()

/** The platform's server channel for connector sessions; bind it to a `LocalAddress`. */
class PlayerServerChannel : LocalServerChannel() {
    override fun newLocalChannel(peer: LocalChannel): LocalChannel =
        if (peer is SessionChannel) PlayerChannel(this, peer, peer.client) else super.newLocalChannel(peer)
}

/** The platform's end of a session: a local channel whose pipeline hands handlers a [Wrapper]. */
internal class PlayerChannel(parent: LocalServerChannel, peer: LocalChannel, client: InetSocketAddress) : LocalChannel(parent, peer) {
    // Set from the super constructor through newChannelPipeline, so it must have no initializer.
    private lateinit var wrapper: Wrapper

    init {
        wrapper.client = client
    }

    override fun newChannelPipeline(): DefaultChannelPipeline {
        wrapper = Wrapper(this)
        return object : DefaultChannelPipeline(wrapper) {}
    }
}

/** What handlers see as their channel: the local channel with the player's address. */
internal class Wrapper(private val source: Channel) : Channel by source {
    @Volatile
    var client: InetSocketAddress? = null

    override fun remoteAddress(): SocketAddress = client ?: source.remoteAddress()
    override fun read(): Channel = apply { source.read() }
    override fun flush(): Channel = apply { source.flush() }
    override fun hashCode(): Int = source.hashCode()
    override fun equals(other: Any?): Boolean = this === other || source == other
    override fun toString(): String = source.toString()
}
