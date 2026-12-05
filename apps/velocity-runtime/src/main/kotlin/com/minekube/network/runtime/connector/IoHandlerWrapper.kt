package com.minekube.network.runtime.connector

import io.netty.channel.IoHandle
import io.netty.channel.IoHandler
import io.netty.channel.IoHandlerContext
import io.netty.channel.IoRegistration
import io.netty.channel.local.LocalIoHandle

/**
 * One event loop for local and native channels. A player's channel lives on such a loop, and Velocity
 * opens the player's backend connection (a native socket) on the same loop. From Connect's injection.
 */
internal class IoHandlerWrapper(private val local: IoHandler, private val sockets: IoHandler) : IoHandler {
    private val nonBlocking = NonBlocking()

    override fun initialize() {
        local.initialize()
        sockets.initialize()
    }

    override fun run(context: IoHandlerContext): Int {
        nonBlocking.base = context
        local.run(nonBlocking)
        return sockets.run(context)
    }

    override fun prepareToDestroy() {
        local.prepareToDestroy()
        sockets.prepareToDestroy()
    }

    override fun destroy() {
        local.destroy()
        sockets.destroy()
    }

    override fun register(handle: IoHandle): IoRegistration = if (handle is LocalIoHandle) local.register(handle) else sockets.register(handle)

    override fun wakeup() {
        local.wakeup()
        sockets.wakeup()
    }

    override fun isCompatible(type: Class<out IoHandle>): Boolean = local.isCompatible(type) || sockets.isCompatible(type)

    /** The local handler must not block the loop; the socket handler does the waiting. */
    private class NonBlocking : IoHandlerContext {
        lateinit var base: IoHandlerContext

        override fun canBlock(): Boolean = false

        override fun delayNanos(currentTimeNanos: Long): Long = base.delayNanos(currentTimeNanos)

        override fun deadlineNanos(): Long = base.deadlineNanos()
    }
}
