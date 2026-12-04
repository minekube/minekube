package com.minekube.runtime

import org.graalvm.polyglot.PolyglotException
import java.util.logging.Logger

/**
 * The base of what a platform adds next to its own API for one bundle: its id and revision, the
 * registrations it owns until it stops, and timed, failure-reporting calls into JS. Getters reach JS
 * as methods (`getId()`), since GraalJS exposes Kotlin properties as Java getters.
 */
abstract class Host(val id: String, private val logger: Logger, private val notify: (String, Boolean) -> Unit) {
    var revision: String = "unloaded"
        internal set
    var previousState: String? = null
        internal set

    private val owned = LinkedHashSet<Subscription>()
    private val warmed = HashSet<String>()
    private var lastError = 0L

    fun log(message: String) = logger.info("[$id] $message")

    /** Shows a bundle failure to developers. */
    fun report(message: String) = notify("$id: $message", true)

    /** Registers what [release] undoes when the subscription closes or the bundle stops. */
    protected fun own(release: () -> Unit): Subscription = Subscription(release) { owned.remove(it) }.also(owned::add)

    /** Calls into JS on the platform's main thread, timed, with failures reported instead of thrown. */
    protected fun invoke(label: String, call: () -> Unit) {
        val started = System.nanoTime()
        try {
            call()
        } catch (failure: PolyglotException) {
            reportError(label, failure)
        } catch (failure: IllegalStateException) {
            reportError(label, failure)
        }
        val millis = (System.nanoTime() - started) / 1_000_000.0
        // A revision's first call of each kind runs its code paths cold; say so instead of looking like a slow handler.
        val first = warmed.add(label)
        if (millis > 10) logger.warning("[$id] $label took ${"%.1f".format(millis)} ms on the main thread${if (first) " (first call, warming up)" else ""}")
    }

    protected fun warn(message: String) = logger.warning("[$id] $message")

    private fun reportError(label: String, failure: Exception) {
        logger.warning("[$id] $label failed: ${failure.message}")
        val now = System.currentTimeMillis()
        if (now - lastError < 5_000) return
        lastError = now
        notify("$id: $label failed. ${failure.message}", true)
    }

    /** Called after everything the bundle owned is released, when the bundle stops. */
    protected open fun closed() {}

    internal fun close() {
        owned.toList().forEach(Subscription::close)
        owned.clear()
        closed()
    }
}

/** A registration the runtime releases when its owner closes it or the bundle stops. */
class Subscription internal constructor(private val release: () -> Unit, private val forget: (Subscription) -> Unit) {
    private var open = true

    fun close() {
        if (!open) return
        open = false
        forget(this)
        release()
    }
}
