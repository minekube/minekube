package com.minekube.runtime

/** What players see of a notice in game: green text in the action bar, which fades after about 3 s, or a red chat line. */
sealed interface InGame {
    val text: String

    data class ActionBar(override val text: String) : InGame

    data class Chat(override val text: String) : InGame
}

/**
 * What players see in game of the bundles' swaps and failures ([Platform.show]), unobtrusive, so chat stays the game's.
 * The log has every notice in full; this is the short version:
 *
 * - a swap, an action bar `✔ <id> reloaded · <revision>` (`installed`, `uninstalled`), or `recovered` once players
 *   saw the bundle fail before. On a fresh server the first installs reach nobody, since nobody is on yet;
 * - a failure, one red chat line with its first line only, for example `✘ mygame failed to load: TypeError: x is
 *   undefined (details in the terminal)`. The same failure again within [window] of its last is counted, not shown;
 *   once it stopped for [window], or after [longest] of repeats, one line says how often it came;
 * - at most [limit] failure lines in [window]; the failures over it are counted and named in one line once there is
 *   room, and a count of repeats waits for room.
 *
 * [tick] ends the windows: the bundles call it with every sync. Any thread: Paper syncs on a thread of its own before
 * its server ticks. What to show is decided under a lock and shown outside it, so a [Platform.show] that fails again,
 * or reports from another thread, finds the notices as they are.
 */
class Notices(
    private val platform: Platform<*>,
    development: Boolean = Development.current.enabled,
    /** Milliseconds, monotonic. */
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
    private val window: Long = 10_000,
    private val longest: Long = 60_000,
    private val limit: Int = 5,
) {
    private class Repeats(var since: Long, var last: Long, var count: Int = 0)

    private val lock = Any()
    /** The failures shown lately, by bundle and line, with how often they came again since. */
    private val shown = LinkedHashMap<Pair<String, String>, Repeats>()
    /** The bundles players saw fail last: their next swap is a recovery. */
    private val failing = HashSet<String>()
    private var budgetSince: Long? = null
    private var spent = 0
    /** Failures the limit held back since the last line that named them, and whose they are. */
    private var held = 0
    private val heldBundles = HashSet<String>()
    private val details = if (development) "details in the terminal" else "details in the server log"

    /** [bundle] is at [revision] now, after [what] happened to it: `installed`, `reloaded` or `uninstalled`. */
    fun swapped(bundle: String, what: String, revision: String? = null) {
        val text = synchronized(lock) {
            val recovered = failing.remove(bundle) && what != "uninstalled"
            // What failed belongs to the revision before: its repeats are over.
            shown.keys.removeIf { it.first == bundle }
            "✔ $bundle ${if (recovered) "recovered" else what}${revision?.let { " · $it" }.orEmpty()}"
        }
        show(setOf(), InGame.ActionBar(text))
    }

    /** [bundle] failed: [text] says how, its first line in game. */
    fun failed(bundle: String, text: String) {
        val line = text.lineSequence().map(String::trim).firstOrNull(String::isNotEmpty) ?: "failed"
        val notice = synchronized(lock) {
            val at = now()
            val repeats = shown[bundle to line]
            when {
                repeats != null -> {
                    repeats.count++
                    repeats.last = at
                    null
                }
                !spend(at) -> {
                    held++
                    heldBundles += bundle
                    null
                }
                else -> {
                    shown[bundle to line] = Repeats(at, at)
                    InGame.Chat("✘ $line ($details)")
                }
            }
        } ?: return
        show(setOf(bundle), notice)
    }

    /** Ends the windows that are over: says how often a failure came again, and how many the limit held back. */
    fun tick() {
        val due = ArrayList<Pair<Set<String>, InGame>>()
        synchronized(lock) {
            val at = now()
            val entries = shown.entries.iterator()
            while (entries.hasNext()) {
                val (key, repeats) = entries.next()
                val quiet = at - repeats.last >= window
                if (!quiet && at - repeats.since < longest) continue
                if (repeats.count > 0) {
                    // Without room the count waits, entry and all, for a later tick.
                    if (!spend(at)) continue
                    due += setOf(key.first) to InGame.Chat("✘ ${key.second} (${times(repeats.count)} more)")
                }
                if (quiet) entries.remove() else {
                    repeats.since = at
                    repeats.count = 0
                }
            }
            if (held > 0 && spend(at)) {
                due += heldBundles.toSet() to InGame.Chat("✘ ${if (held == 1) "1 more failure" else "$held more failures"} ($details)")
                held = 0
                heldBundles.clear()
            }
        }
        for ((bundles, notice) in due) show(bundles, notice)
    }

    /** Shows [notice], outside the lock; once players saw it, [failed] bundles recover with their next swap. */
    private fun show(failed: Set<String>, notice: InGame) {
        val seen = runCatching { platform.show(notice) }.getOrElse {
            platform.log("Showing \"${notice.text}\" in game failed: $it", true)
            false
        }
        if (seen && failed.isNotEmpty()) synchronized(lock) { failing += failed }
    }

    private fun times(count: Int) = if (count == 1) "once" else "$count times"

    /** Whether one more failure line fits into the current window. */
    private fun spend(at: Long): Boolean {
        val since = budgetSince
        if (since == null || at - since >= window) {
            budgetSince = at
            spent = 0
        }
        if (spent >= limit) return false
        spent++
        return true
    }
}
