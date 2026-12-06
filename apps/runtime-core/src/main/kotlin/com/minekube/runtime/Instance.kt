package com.minekube.runtime

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap

/**
 * This process as an instance of a network: the connector, while it runs, signs tokens and the bundles' requests to
 * the Minekube API with the instance's key, which never leaves it. One per process, like the connector, which sets
 * [link] when it starts and clears it when it stops. Without a connector (a client, a server without
 * `connector.json`) it stays null.
 */
object Instance {
    /** What the connector does for the bundles. */
    interface Link {
        /** Signs a short-lived token for an audience; null while the instance belongs to no network. */
        fun token(audience: String): String?

        /** Which managed instance this is, as JSON (`name`, `generation`, `definition`, `input`); null for a joined one. */
        fun self(): String?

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

    /** The SHA-256 (hex) of each bundle that runs, by bundle; [Bundles] keeps it. */
    private val bundles = ConcurrentHashMap<String, String>()

    /** A token for [audience], or null when this process belongs to no network. */
    fun token(audience: String): String? = link?.token(audience)

    /** Which managed instance this is, as JSON, or null for a joined instance or one in no network. */
    fun self(): String? = link?.self()

    /** A request to the API through the connector, or null when this process belongs to no network. */
    fun api(method: String, path: String, body: String?): CompletableFuture<ApiAnswer>? = link?.api(method, path, body)

    /** The digests of the bundles that run now, which the connector reports to the API. */
    fun running(): List<String> = bundles.values.toSortedSet().toList()

    /** Records that [bundle] runs [digest] now, or nothing for null, and tells the connector right away. */
    internal fun running(bundle: String, digest: String?) {
        if (digest == null) bundles.remove(bundle) else bundles[bundle] = digest
        link?.running(running())
    }
}

/** The API's answer to a bundle's request: its status and body. */
class ApiAnswer(val status: Int, val body: String)
