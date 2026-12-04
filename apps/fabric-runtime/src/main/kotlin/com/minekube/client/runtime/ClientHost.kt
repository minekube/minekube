package com.minekube.client.runtime

import com.minekube.runtime.Host
import com.minekube.runtime.Subscription
import net.minecraft.client.Minecraft
import org.graalvm.polyglot.Value

/**
 * What the client runtime adds next to the client's own API: the client, tasks on client ticks and
 * the sections it draws again, both ending with the bundle. Everything else a bundle does, it does
 * through `Minecraft.getInstance()`.
 */
class ClientHost internal constructor(private val runtime: MinekubeClient, id: String) : Host(id, runtime.logger, runtime::notify) {
    val client: Minecraft get() = Minecraft.getInstance()
    override val gameTime: Long? get() = client.level?.gameTime

    private class Task(var remaining: Long, val period: Long, val run: Value)
    private val tasks = mutableListOf<Task>()

    /**
     * Runs [task] at the [delayTicks]th client tick from now (the next one for 0 or 1, as Paper's
     * scheduler does), then every [periodTicks] when it is positive.
     */
    fun schedule(delayTicks: Long, periodTicks: Long, task: Value): Subscription {
        val scheduled = Task(delayTicks, periodTicks, task)
        tasks += scheduled
        return own { tasks.remove(scheduled) }
    }

    private val sectionListeners = mutableListOf<Value>()

    /**
     * Calls [listener] at the end of every client tick with the sections the client marked to be
     * drawn again since the last one, as `x, y, z` triples in an `int[]`, when there were any.
     */
    fun onSectionsChanged(listener: Value): Subscription {
        sectionListeners += listener
        return own { sectionListeners.remove(listener) }
    }

    internal fun sectionsChanged(sections: IntArray) {
        for (listener in sectionListeners.toList()) invoke("section listener") { listener.executeVoid(sections) }
    }

    internal fun tick() {
        for (task in tasks.toList()) {
            if (task !in tasks || --task.remaining > 0) continue
            if (task.period > 0) task.remaining = task.period else tasks.remove(task)
            invoke("scheduled task") { task.run.executeVoid() }
        }
    }

    override fun closed() {
        runtime.forget(this)
    }
}
