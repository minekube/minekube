package com.minekube.runtime

import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * The bundle thread of a platform that makes it itself ([executor]), as a caller waiting for it sees it ([Host.await]):
 * whether it makes progress, and where it is.
 *
 * It makes progress while it runs (state `RUNNABLE`, or `NEW` or not made yet: it is about to run a task), and when it
 * started or finished a task since the caller last looked, as a backlog does whose tasks each wait a moment (a short
 * `join`, a lock, a sleep). A call it has not started is skipped once it made no progress for [stalled], as when it
 * waits for the caller; the caller warns once it waited [slow], and skips a call not started yet after [limit], whatever
 * the thread does. When one task held a call that long, while that task still runs ([isOverdue]) later calls wait only
 * [stalled]. Durations in nanoseconds.
 */
class BundleThread(
    private val name: String,
    val stalled: Long = TimeUnit.SECONDS.toNanos(1),
    val slow: Long = TimeUnit.SECONDS.toNanos(5),
    val limit: Long = TimeUnit.SECONDS.toNanos(30),
) {
    @Volatile
    private var thread: Thread? = null

    /** Tasks started plus tasks finished; written by the bundle thread only. */
    @Volatile
    var steps: Long = 0
        private set

    /** [steps] when a call was skipped at [limit]; -1 while none was. */
    @Volatile
    private var overdueAt = -1L

    /**
     * The executor of the bundle thread, made on first use: one daemon thread named [name], which counts each task as it
     * starts and ends. Not for [unseen], which stands for a thread the platform makes itself.
     */
    val executor: ScheduledThreadPoolExecutor by lazy {
        check(this !== unseen) { "the unseen bundle thread has no executor" }
        object : ScheduledThreadPoolExecutor(1, { task -> Thread(task, name).also { it.isDaemon = true; thread = it } }) {
            override fun beforeExecute(t: Thread, r: Runnable) {
                steps++
            }

            override fun afterExecute(r: Runnable, t: Throwable?) {
                steps++
            }
        }
    }

    /**
     * Marks the task the thread runs at [at] steps as one that held a call past [limit] on its own, the thread in it for
     * the whole wait; nothing once it moved on, or for [unseen], which counts no steps.
     */
    fun overdue(at: Long) {
        if (this !== unseen) overdueAt = at
    }

    /** Whether the task that held a call past [limit] on its own still runs: it finishing, or any other step, clears it. */
    val isOverdue: Boolean get() = overdueAt == steps

    fun isCurrent(): Boolean = Thread.currentThread() === thread

    /** Whether it runs now, rather than waits, sleeps or is blocked; a thread not made yet is about to run. */
    val running: Boolean get() = when (thread?.state) {
        null, Thread.State.NEW, Thread.State.RUNNABLE -> true
        else -> false
    }

    /** Its top [frames] stack frames, innermost first, for a log line. */
    fun where(frames: Int = 8): String = thread?.stackTrace?.take(frames)?.joinToString(" < ")?.ifEmpty { null } ?: "no frames"

    companion object {
        /** For a platform that does not make its bundle thread: always running, so only [slow] and [limit] apply. */
        val unseen = BundleThread("unseen")
    }
}
