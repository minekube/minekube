package com.minekube.runtime

/**
 * This process as an instance of a network: the connector, while it runs, signs tokens with the instance's key,
 * which never leaves it. One per process, like the connector, which sets [signer] when it starts and clears it
 * when it stops. Without a connector (a client, a server without `connector.json`) it stays null.
 */
object Instance {
    /** Signs a short-lived token for an audience; null while the instance belongs to no network. */
    fun interface Signer {
        fun token(audience: String): String?
    }

    @Volatile
    var signer: Signer? = null

    /** A token for [audience], or null when this process belongs to no network. */
    fun token(audience: String): String? = signer?.token(audience)
}
