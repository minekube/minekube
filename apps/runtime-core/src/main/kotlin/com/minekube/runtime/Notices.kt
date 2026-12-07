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
 * - a swap, an action bar `✔ <id> reloaded · <revision>` (`installed`, `uninstalled`), or `recovered` once the bundle
 *   failed before. On a fresh server the first installs reach nobody, since nobody is on yet;
 * - a failure, one red chat line with its first line only, for example `✘ mygame failed to load: TypeError: x is
 *   undefined (details in the terminal)`. The same failure again within [window] of its last is counted, not shown;
 *   once it stopped for [window], or after [longest] of repeats, one line says how often it came;
 * - at most [limit] failure lines in [window]; those over it are counted and named in one line once there is room.
 *
 * [tick] ends the windows: the bundles call it with every sync. Any thread: Paper syncs on a thread of its own before
 * its server ticks.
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

    /** The failures shown lately, by bundle and line, with how often they came again since. */
    private val shown = LinkedHashMap<Pair<String, String>, Repeats>()
    /** The bundles whose last notice was a failure: their next swap is a recovery. */
    private val failing = HashSet<String>()
    private var budgetSince: Long? = null
    private var spent = 0
    /** Failure lines the limit held back since the last line that named them. */
    private var held = 0
    private val details = if (development) "details in the terminal" else "details in the server log"

    /** [bundle] is at [revision] now, after [what] happened to it: `installed`, `reloaded` or `uninstalled`. */
    @Synchronized
    fun swapped(bundle: String, what: String, revision: String? = null) {
        val recovered = failing.remove(bundle) && what != "uninstalled"
        // What failed belongs to the revision before: its repeats are over.
        shown.keys.removeIf { it.first == bundle }
        platform.show(InGame.ActionBar("✔ $bundle ${if (recovered) "recovered" else what}${revision?.let { " · $it" }.orEmpty()}"))
    }

    /** [bundle] failed: [text] says how, its first line in game. */
    @Synchronized
    fun failed(bundle: String, text: String) {
        failing += bundle
        val line = text.lineSequence().map(String::trim).firstOrNull(String::isNotEmpty) ?: "failed"
        val at = now()
        shown[bundle to line]?.let {
            it.count++
            it.last = at
            return
        }
        if (!spend(at)) {
            held++
            return
        }
        shown[bundle to line] = Repeats(at, at)
        platform.show(InGame.Chat("✘ $line ($details)"))
    }

    /** Ends the windows that are over: says how often a failure came again, and how many the limit held back. */
    @Synchronized
    fun tick() {
        val at = now()
        val entries = shown.entries.iterator()
        while (entries.hasNext()) {
            val (key, repeats) = entries.next()
            val quiet = at - repeats.last >= window
            if (!quiet && at - repeats.since < longest) continue
            if (repeats.count > 0) {
                if (spend(at)) platform.show(InGame.Chat("✘ ${key.second} (${times(repeats.count)} more)")) else held += repeats.count
            }
            if (quiet) entries.remove() else {
                repeats.since = at
                repeats.count = 0
            }
        }
        if (held > 0 && spend(at)) {
            platform.show(InGame.Chat("✘ ${if (held == 1) "1 more failure" else "$held more failures"} ($details)"))
            held = 0
        }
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
