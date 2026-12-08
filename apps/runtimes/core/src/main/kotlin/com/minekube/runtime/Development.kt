package com.minekube.runtime

import java.util.UUID

/**
 * Whether this instance runs for development, as its host says, and nothing else: `MINEKUBE_DEV=1` in its environment,
 * which `mk server` and the process host of `mk dev` set. Hosts of remote and production instances never set it, and
 * nothing is guessed from addresses or names.
 *
 * On a development instance every player sees the runtime's notices ([Notices]), not only those allowed `minekube.dev`,
 * and the players `MINEKUBE_DEV_OPS` names by UUID (comma-separated: the account `mk` is logged in as, with the UUID it
 * has on that server) become operators when they join. Elsewhere `MINEKUBE_DEV_OPS` counts for nothing.
 */
class Development(val enabled: Boolean, operators: Set<UUID>) {
    /** Who becomes an operator on joining: only on a development instance. */
    val operators: Set<UUID> = if (enabled) operators else emptySet()

    /** A line for the log at start on a development instance; null elsewhere. */
    fun describe(): String? = if (!enabled) null else
        "Development instance (MINEKUBE_DEV=1): every player sees the game bundles' notices" +
            if (operators.isEmpty()) "" else "; ${operators.joinToString()} become operators on joining"

    companion object {
        /** The instance's setting, from its environment, read once. */
        val current: Development by lazy { of(System.getenv()) }

        fun of(environment: Map<String, String>): Development = Development(
            environment["MINEKUBE_DEV"] == "1",
            environment["MINEKUBE_DEV_OPS"].orEmpty().split(',').map(String::trim).filter(String::isNotEmpty)
                .mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }.toSet(),
        )
    }
}
