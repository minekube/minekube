package com.minekube.runtime

import com.oracle.truffle.tools.profiler.CPUSampler
import com.oracle.truffle.tools.profiler.ProfilerNode
import org.graalvm.polyglot.Engine

/**
 * The Truffle CPU sampler of an engine ([CPUSampler], the `profiler-tool` jar every runtime ships): a thread takes a
 * sample of the JS stack of each context that runs, every period, and each node of the call tree counts the samples it
 * was the innermost frame of, with their times. It is a Truffle instrument, so switching it on or off recompiles code
 * that runs ([Profiler] says so to whoever asks for it). Used through [Profiler], which holds its lock.
 */
internal class JsSampler(engine: Engine) {
    private val sampler: CPUSampler = checkNotNull(CPUSampler.find(engine)) { "The engine has no CPU sampler: the profiler-tool jar is not on the class path" }
    private var periodMillis = 10L

    fun start(periodMillis: Long) {
        this.periodMillis = periodMillis
        sampler.period = periodMillis
        sampler.setGatherSelfHitTimes(true)
        sampler.clearData()
        sampler.isCollecting = true
    }

    fun stop() {
        sampler.isCollecting = false
        sampler.clearData()
    }

    /**
     * The samples as Chrome's `.cpuprofile`: the call tree as nodes with their frames, and the samples in time order
     * with the time between them. The frames name the bundle's file (`hub.js`) and the generated code's line and column,
     * which the CLI maps back to the sources with the bundle's source map. [revisions] says which revision of each
     * bundle runs now; each script (a bundle's file at one revision, `scriptId` of the frames) says its own bundle and
     * revision in `minekube.scripts`, which is what maps a frame with its own revision's source map after a swap.
     */
    fun cpuProfile(revisions: Map<String, String>): String {
        // The tree's nodes by id - 2 (the root is 1), in the order the tree is walked.
        val nodes = ArrayList<String>()
        val timed = ArrayList<Hit>()
        // Samples whose time the sampler did not keep (it keeps them up to a limit), by node.
        val untimed = ArrayList<Hit>()
        // A script is a bundle's file at one revision: a swap's samples stay with the revision that ran, as the sampler keeps those of closed contexts.
        val scripts = HashMap<String, Int>()
        val scriptRevisions = HashMap<Int, Pair<String, String>>()
        fun add(node: ProfilerNode<CPUSampler.Payload>): Int {
            val id = nodes.size + 2
            nodes.add("")
            val section = node.sourceSection?.takeIf { it.isAvailable }
            val url = section?.source?.name ?: ""
            val of = bundleOfSource(section?.source?.uri)
            val script = if (url.isEmpty()) 0 else scripts.getOrPut(section?.source?.uri?.toString() ?: url) { scripts.size + 1 }
            if (script != 0 && of != null) scriptRevisions[script] = of
            val times = node.payload.selfHitTimes
            times.forEach { timed.add(Hit(it, id)) }
            repeat(maxOf(node.payload.selfHitCount - times.size, 0)) { untimed.add(Hit(0, id)) }
            val children = node.children.map { add(it) }
            nodes[id - 2] = "{\"id\":$id,\"callFrame\":${callFrame(node.rootName ?: "(anonymous)", script, url, (section?.startLine ?: 0) - 1, (section?.startColumn ?: 0) - 1)}," +
                "\"hitCount\":${node.payload.selfHitCount},\"children\":[${children.joinToString(",")}]}"
            return id
        }
        val roots = ArrayList<Int>()
        for (data in sampler.dataList) for (threadRoots in data.threadData.values) for (node in threadRoots) roots.add(add(node))
        timed.sortBy { it.time }
        // Chrome's times are microseconds; the sampler's are the milliseconds it took the samples at.
        val start = (timed.firstOrNull()?.time ?: System.currentTimeMillis()) * 1000
        var at = start
        val samples = ArrayList<Int>(timed.size + untimed.size)
        val deltas = ArrayList<Long>(timed.size + untimed.size)
        for (hit in timed) {
            samples.add(hit.node)
            deltas.add(hit.time * 1000 - at)
            at = hit.time * 1000
        }
        for (hit in untimed) {
            at += periodMillis * 1000
            samples.add(hit.node)
            deltas.add(periodMillis * 1000)
        }
        val rootFrame = callFrame("(root)", 0, "", -1, -1)
        val bundles = revisions.entries.sortedBy { it.key }.joinToString(",") { "${quote(it.key)}:${quote(it.value)}" }
        val scriptList = scriptRevisions.entries.sortedBy { it.key }.joinToString(",") { "\"${it.key}\":{\"bundle\":${quote(it.value.first)},\"revision\":${quote(it.value.second)}}" }
        return "{\"nodes\":[{\"id\":1,\"callFrame\":$rootFrame,\"hitCount\":0,\"children\":[${roots.joinToString(",")}]}" +
            nodes.joinToString("") { ",$it" } +
            "],\"startTime\":$start,\"endTime\":$at,\"samples\":[${samples.joinToString(",")}],\"timeDeltas\":[${deltas.joinToString(",")}]," +
            "\"minekube\":{\"periodMillis\":$periodMillis,\"bundles\":{$bundles},\"scripts\":{$scriptList}}}"
    }

    private fun callFrame(name: String, script: Int, url: String, line: Int, column: Int) =
        "{\"functionName\":${quote(name)},\"scriptId\":\"$script\",\"url\":${quote(url)},\"lineNumber\":$line,\"columnNumber\":$column}"

    private class Hit(val time: Long, val node: Int)
}

/** [text] as a JSON string. */
internal fun quote(text: String): String = buildString {
    append('"')
    for (c in text) {
        when {
            c == '"' -> append("\\\"")
            c == '\\' -> append("\\\\")
            c < ' ' -> append("\\u%04x".format(c.code))
            else -> append(c)
        }
    }
    append('"')
}
