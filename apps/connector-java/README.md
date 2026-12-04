# Java Connector

**Ownership:** [Connect Java](https://github.com/minekube/connect-java) stays a standalone public repo with its own releases, issues, and plugin builds. This directory describes how the private stack integrates it.

**Target:** Continue shipping the connector for its supported Minecraft server and proxy platforms. Pin a released plugin artifact for stack tests. Use the pinned source at [`vendor/connect-java`](../../vendor/connect-java) for cross-repo integration work.

**First slice:** Use an unchanged released plugin against the new Connect Worker and gameplay edge. Verify registration, reconnect, proposal acceptance and rejection, and the callback to the correct edge. Add new connector capabilities only when a specific compatibility or migration need calls for one.
