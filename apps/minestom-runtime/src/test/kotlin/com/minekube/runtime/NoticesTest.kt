package com.minekube.runtime

import java.util.UUID
import java.util.logging.Logger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * What players see in game of swaps and failures ([Notices]), on a clock the test moves: swaps in the action bar, a
 * failure's first line once in chat, repeats counted, failures over the limit held back and named later.
 */
class NoticesTest {
    private var clock = 0L
    private val platform = ShowingPlatform()
    private val notices = Notices(platform, development = true, now = { clock }, window = 10_000, longest = 60_000, limit = 3)

    private fun advance(millis: Long) {
        clock += millis
        notices.tick()
    }

    @Test
    fun `a swap is a moment in the action bar, never chat`() {
        notices.swapped("mygame", "reloaded", "6700665a")
        notices.swapped("mygame", "uninstalled")
        assertEquals(listOf<InGame>(InGame.ActionBar("✔ mygame reloaded · 6700665a"), InGame.ActionBar("✔ mygame uninstalled")), platform.shown)
    }

    @Test
    fun `a failure is its first line in red, and the next swap of that bundle a recovery`() {
        notices.failed("mygame", "mygame failed to load: TypeError: x is undefined\n    at game.js:3:7\n    at start")
        notices.swapped("other", "reloaded", "11111111")
        notices.swapped("mygame", "reloaded", "22222222")
        notices.swapped("mygame", "reloaded", "33333333")
        assertEquals(
            listOf<InGame>(
                InGame.Chat("✘ mygame failed to load: TypeError: x is undefined (details in the terminal)"),
                InGame.ActionBar("✔ other reloaded · 11111111"),
                InGame.ActionBar("✔ mygame recovered · 22222222"),
                InGame.ActionBar("✔ mygame reloaded · 33333333"),
            ),
            platform.shown,
        )
    }

    @Test
    fun `outside development the details are in the server log`() {
        Notices(platform, development = false, now = { clock }).failed("mygame", "mygame: boom")
        assertEquals(listOf<InGame>(InGame.Chat("✘ mygame: boom (details in the server log)")), platform.shown)
    }

    @Test
    fun `the same failure again shows once, and how often it came once it stops`() {
        repeat(20) {
            notices.failed("mygame", "mygame: tick failed: boom")
            advance(1_000)
        }
        assertEquals(listOf<InGame>(InGame.Chat("✘ mygame: tick failed: boom (details in the terminal)")), platform.shown)
        advance(9_000)
        assertEquals(InGame.Chat("✘ mygame: tick failed: boom (19 times more)"), platform.shown.last())
        assertEquals(2, platform.shown.size)
        // Over: it shows again.
        notices.failed("mygame", "mygame: tick failed: boom")
        assertEquals(3, platform.shown.size)
    }

    @Test
    fun `a failure that never stops says how often it came once a minute`() {
        notices.failed("mygame", "mygame: tick failed: boom")
        repeat(120) {
            advance(1_000)
            notices.failed("mygame", "mygame: tick failed: boom")
        }
        assertEquals(
            listOf<InGame>(
                InGame.Chat("✘ mygame: tick failed: boom (details in the terminal)"),
                InGame.Chat("✘ mygame: tick failed: boom (59 times more)"),
                InGame.Chat("✘ mygame: tick failed: boom (60 times more)"),
            ),
            platform.shown,
        )
    }

    @Test
    fun `a swap ends the repeats of the revision before`() {
        notices.failed("mygame", "mygame: tick failed: boom")
        notices.failed("mygame", "mygame: tick failed: boom")
        notices.swapped("mygame", "reloaded", "22222222")
        notices.failed("mygame", "mygame: tick failed: boom")
        advance(10_000)
        assertEquals(
            listOf<InGame>(
                InGame.Chat("✘ mygame: tick failed: boom (details in the terminal)"),
                InGame.ActionBar("✔ mygame recovered · 22222222"),
                InGame.Chat("✘ mygame: tick failed: boom (details in the terminal)"),
            ),
            platform.shown,
        )
    }

    @Test
    fun `failures over the limit are held back and named once there is room`() {
        repeat(5) { notices.failed("game$it", "game$it failed to load: boom") }
        assertEquals(3, platform.shown.size)
        advance(5_000)
        assertEquals(3, platform.shown.size)
        advance(5_000)
        assertEquals(InGame.Chat("✘ 2 more failures (details in the terminal)"), platform.shown.last())
        assertEquals(4, platform.shown.size)
        advance(1_000)
        assertEquals(4, platform.shown.size)
    }

    @Test
    fun `a swap is never held back by failures`() {
        repeat(10) { notices.failed("game$it", "game$it failed to load: boom") }
        notices.swapped("game0", "reloaded", "22222222")
        assertEquals(InGame.ActionBar("✔ game0 recovered · 22222222"), platform.shown.last())
    }

    @Test
    fun `a count of repeats waits for room and is no failure of its own`() {
        notices.failed("mygame", "mygame: tick failed: boom")
        repeat(4) {
            clock += 1_000
            notices.failed("mygame", "mygame: tick failed: boom")
        }
        // A new window, which three other failures fill, and a fourth the limit holds back.
        clock = 15_000
        listOf("d", "e", "f", "g").forEach { notices.failed(it, "$it failed to load: boom") }
        notices.tick()
        assertEquals(4, platform.shown.size)
        advance(10_000)
        assertEquals(
            listOf<InGame>(InGame.Chat("✘ mygame: tick failed: boom (4 times more)"), InGame.Chat("✘ 1 more failure (details in the terminal)")),
            platform.shown.takeLast(2),
        )
    }

    @Test
    fun `showing may report a failure itself, and a show that throws is logged, not the end of the notices`() {
        notices.failed("mygame", "mygame: tick failed: boom")
        notices.failed("mygame", "mygame: tick failed: boom")
        // As a game's event listener on the platform's chat could: it fails while the notices show a line.
        platform.onShow = { if (it.text.endsWith("(once more)")) notices.failed("chat", "chat: listener failed: boom") }
        advance(10_000)
        assertEquals(
            listOf<InGame>(InGame.Chat("✘ mygame: tick failed: boom (once more)"), InGame.Chat("✘ chat: listener failed: boom (details in the terminal)")),
            platform.shown.takeLast(2),
        )
        platform.onShow = { error("no players today") }
        notices.failed("other", "other: boom")
        notices.swapped("other", "reloaded", "22222222")
        advance(10_000)
        assertEquals(2, platform.logged.size)
        assertTrue(platform.logged.first().contains("no players today"))
        platform.onShow = {}
        notices.swapped("mygame", "reloaded", "33333333")
        assertEquals(InGame.ActionBar("✔ mygame recovered · 33333333"), platform.shown.last())
    }

    @Test
    fun `a failure nobody saw makes the next swap no recovery`() {
        platform.seen = false
        notices.failed("mygame", "mygame failed to load: boom")
        platform.seen = true
        notices.swapped("mygame", "reloaded", "22222222")
        assertEquals(InGame.ActionBar("✔ mygame reloaded · 22222222"), platform.shown.last())
    }

    @Test
    fun `a failure without a message still says something`() {
        notices.failed("mygame", "\n  \n")
        assertTrue(platform.shown.single().text.startsWith("✘ failed"))
    }

    @Test
    fun `development is what the host set, and operators only count there`() {
        val developer = UUID.randomUUID()
        assertEquals(setOf(developer), Development.of(mapOf("MINEKUBE_DEV" to "1", "MINEKUBE_DEV_OPS" to " $developer, not-a-uuid,")).operators)
        assertEquals(emptySet<UUID>(), Development.of(mapOf("MINEKUBE_DEV_OPS" to "$developer")).operators)
        assertEquals(false, Development.of(mapOf("MINEKUBE_DEV" to "true")).enabled)
        assertEquals(false, Development.of(emptyMap()).enabled)
    }

    private class NoHost(id: String, platform: ShowingPlatform) : Host(id, platform, Logger.getLogger("NoticesTest")) {
        override val gameTime: Long? get() = null
    }

    private class ShowingPlatform : Platform<NoHost> {
        val shown = mutableListOf<InGame>()
        val logged = mutableListOf<String>()
        /** Whether anyone is there to see what is shown. */
        var seen = true
        /** What else showing does, after it recorded the notice. */
        var onShow: (InGame) -> Unit = {}
        override val bundleThreadName = "test thread"
        override val callBudget = 10L
        override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
        override fun host(id: String) = NoHost(id, this)
        override fun log(message: String, failure: Boolean) {
            logged += message
        }
        override fun show(notice: InGame): Boolean {
            shown += notice
            onShow(notice)
            return seen
        }
        override fun isBundleThread() = true
        override fun runOnBundleThread(task: () -> Unit) = task()
    }
}
