package com.minekube.runtime

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap

/**
 * This process as an instance of a network: the connector, while it runs, signs tokens and the bundles' requests to
 * the Minekube API with the instance's key, which never leaves it. One per process, like the connector, which
 * [connect]s when it starts and [disconnect]s when it stops. Without a connector (a client, a server without
 * `connector.json`) [link] stays null.
 */
object Instance {
    /** What the connector does for the bundles. */
    interface Link {
        /** Signs a short-lived token for an audience; null while the instance belongs to no network. */
        fun token(audience: String): String?

        /**
         * Whether this is a managed instance and which, as JSON tagged by `_tag`: `Managed` (with `name`, `generation`,
         * `definition`, `input`), `NotManaged`, or `Unknown` until the API said; null once the connector stopped.
         */
        fun self(): String?

        /**
         * The network the instance is in now, which its tokens and API requests are for: null while it is in none, its
         * connector reads a file instead of an API, or it stopped. A rejoin changes it.
         */
        fun network(): String?

        /**
         * Asks the API for what a bundle may ask (its own network's instances), signed with the instance's key; null
         * while the instance belongs to no network. Throws [IllegalArgumentException] with the connector's reason for a
         * request a bundle may not make, which is never sent.
         */
        fun api(method: String, path: String, body: String?): CompletableFuture<ApiAnswer>?

        /** Tells the connector the digests of the bundles that run, which it reports to the API when they changed. */
        fun running(digests: List<String>)
    }

    @Volatile
    var link: Link? = null
        private set

    /** The SHA-256 (hex) of each bundle that runs, by bundle; [Bundles] keeps it. */
    private val bundles = ConcurrentHashMap<String, String>()

    /** A token for [audience], or null when this process belongs to no network. */
    fun token(audience: String): String? = link?.token(audience)

    /** Whether this is a managed instance and which, as JSON tagged by `_tag`; null without a connector. */
    fun self(): String? = link?.self()

    /** The network this process is in now, or null when it is in none. */
    fun network(): String? = link?.network()

    /** A request to the API through the connector, or null when this process belongs to no network. */
    fun api(method: String, path: String, body: String?): CompletableFuture<ApiAnswer>? = link?.api(method, path, body)

    /** The digests of the bundles that run now, which the connector reports to the API. */
    fun running(): List<String> = bundles.values.toSortedSet().toList()

    /**
     * Records that [bundle] runs [digest] now, or nothing for null, and tells the connector right away. Changes and what
     * the connector hears go one at a time, so an older set never follows a newer one.
     */
    @Synchronized
    internal fun running(bundle: String, digest: String?) {
        if (digest == null) bundles.remove(bundle) else bundles[bundle] = digest
        link?.running(running())
    }

    /** The connector started: it does what [link] says from now on, told first which bundles run. */
    @Synchronized
    fun connect(link: Link) {
        this.link = link
        link.running(running())
    }

    /** The connector stopped. */
    @Synchronized
    fun disconnect() {
        link = null
    }
}

/** The API's answer to a bundle's request: its status, its `Retry-After` in seconds (-1 without one) and its body. */
class ApiAnswer(val status: Int, val retryAfter: Int, val body: String)
