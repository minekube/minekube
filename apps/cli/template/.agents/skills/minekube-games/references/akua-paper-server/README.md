# Paper server

An Akua Package that runs a server for Minecraft: Java Edition with [Paper](https://papermc.io). Players join it through [Minekube Connect](https://connect.minekube.com) at `<endpoint>.play.minekube.net`, without an open port. Akua publishes it as a catalog app and shares it through an Offer link, so a new person installs it on their free trial server.

Your server is listed publicly in the Minekube Connect server browser.

NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.

## What it runs

- The [itzg `minecraft` Helm chart](https://github.com/itzg/minecraft-server-charts/tree/master/charts/minecraft) 5.4.1 (MIT), an OCI dependency that `akua pkg publish` embeds in the Package. It runs the public [`itzg/minecraft-server`](https://github.com/itzg/docker-minecraft-server) image (Apache-2.0), pinned by digest, with `TYPE=PAPER`. At its first start the image downloads Paper from PaperMC and the [Minekube Connect plugin](https://github.com/minekube/connect-java) (MIT) 0.16.0 from Modrinth (version `qQOM30Zk`), and Paper downloads the Minecraft server from Mojang. Neither this Package nor Akua distributes them. The world lives on a 10 GiB volume, `<release>-data`, the same claim as in 0.1.x, so an upgraded Install keeps its world.
- `<release>-connect`: a static page at the Install's HTTPS address, served by the public `busybox` image (pinned by digest, `httpd` only) from a ConfigMap the Package renders. It shows the address players type into Minecraft: Java Edition: `<endpoint>.play.minekube.net`. `<url>/address.txt` returns only that address, one line, so a person's coding agent can read it: `akua installs get <install>` gives the Install's `url`, and fetching `<url>/address.txt` gives the address.

The Connect plugin opens an outbound tunnel to Minekube Connect, so the server needs no host port and any number of Installs share a node. Unless `connect_endpoint` sets one, the endpoint is the first 16 characters of the Install's ID after `inst_` (a release name that gives no valid name fails the render and asks for `connect_endpoint`): Install `inst_wt83esyugb4nczdn7` is `wt83esyugb4nczdn.play.minekube.net`. On its first start the plugin stores a token in `plugins/connect/token.json` on the world volume; that token owns the endpoint name for good.

The server runs in online mode only: Java Edition players with a genuine account join, as the [Minecraft Usage Guidelines](https://www.minecraft.net/en-us/usage-guidelines) require for servers. Connect hands players to it with `enforce-secure-profile=false`, which Connect requires.

## Dependencies and typing

`akua.toml` declares three dependencies, each pinned by digest in `akua.lock`:

| Dependency    | Source                                                       | Used as                                                                                              |
| ------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `minecraft`   | `oci://ghcr.io/itzg/minecraft-server-charts/minecraft` 5.4.1 | `charts.minecraft`, the server; embedded on publish                                                  |
| `k8s`         | `oci://ghcr.io/kcl-lang/k8s` 1.35                            | `k8s.api.apps.v1`, `k8s.api.core.v1`: typed Kubernetes schemas                                       |
| `gateway_api` | Gateway API v1.4.1 git tag, only its HTTPRoute CRD file      | `crds.gateway_api.gateway_networking_k8s_io.v1`: the typed `HTTPRoute`, generated into `.akua/crds/` |

Every resource the Package writes itself (the world's PersistentVolumeClaim, the Connect token Secret, the connect page's ConfigMap, Deployment and Service, and its HTTPRoute) is built from these schemas, so a misspelled field or a wrong type fails `akua pkg render` with the file and line. The chart's own output is Helm's. Its values are not typed in KCL: the chart's `values.schema.json` has no root `"type": "object"`, so Akua generates no `Values` schema for it, and Helm checks the values against that file.

## The Minecraft EULA

The Minecraft server only starts once its operator accepts the [Minecraft EULA](https://aka.ms/MinecraftEULA). The person who installs this Package is that operator, so they accept it themselves: `accept_minecraft_eula` has no default, an Offer must not prefill or lock it, and the Install does not render unless it is `true`.

## Inputs

| Input                   | Default                           | Meaning                                                                                |
| ----------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| `accept_minecraft_eula` | none                              | Must be `true`: the installing person accepts the Minecraft EULA                       |
| `motd`                  | `A Paper server on Akua`          | Message under the server's name in the server list                                     |
| `game_mode`             | `survival`                        | `survival`, `creative` or `adventure`                                                  |
| `difficulty`            | `easy`                            | `peaceful`, `easy`, `normal` or `hard`                                                 |
| `max_players`           | `10`                              | 1 to 50                                                                                |
| `operators`             | empty                             | Minecraft usernames with operator rights, separated by commas                          |
| `connect_endpoint`      | 16 characters of the Install's ID | The name in `<name>.play.minekube.net`: 4 to 16 lowercase letters, digits and hyphens  |
| `connect_token`         | empty                             | Advanced, sensitive: an earlier server's Connect token, to keep the name it registered |
| `modrinth_projects`     | none                              | Advanced: more plugins from Modrinth, as `slug` or `slug:versionId`                    |
| `plugin_urls`           | none                              | Advanced: plugin jars the server downloads at start, as https URLs                     |
| `minecraft_version`     | `26.3`                            | Advanced: the Minecraft version Paper runs                                             |
| `memory_limit`          | `2560Mi`                          | Advanced: the server's memory limit; Java gets 65 % of it as heap                      |
| `chart_values`          | none                              | Advanced: any value of the itzg chart, merged over this Package's values               |

Akua binds `namespace`, `release_name` and `primary_url`.

`connect_endpoint` is one lowercase DNS label of 4 to 16 characters, starting and ending with a letter or digit. The 16-character limit is Minekube Connect's own: neither the plugin nor the public Connect sources validate the name ([`connect-java` `ConnectConfig.java:76-83`](https://github.com/minekube/connect-java/blob/35e70a2123f58aa430e9e11de627a60f880b3f4f/core/src/main/java/com/minekube/connect/config/ConnectConfig.java#L76-L83) passes `CONNECT_ENDPOINT` through as is), but Connect's WatchService refuses other names with `invalid endpoint name format` (HTTP 400). Measured on 2026-12-03 with WebSocket upgrades to `wss://watch-connect.minekube.net`: 4 to 16 characters answered 101, 1 to 3 and 17 to 21 characters answered 400, as did a leading hyphen; digits, including a leading one, were accepted. Connect also accepted uppercase letters, `_` and `.`; the Package allows only what is also a DNS label. A name stays with the first token that registered it: any other token gets `CONNECT_AUTH_TOKEN_ENDPOINT_MISMATCH` (HTTP 401), also after the first server is gone, and the plugin keeps logging the error and retrying. The default name cannot collide in practice: Install IDs are 17 random base36 characters, so 16 of them carry about 83 bits, and among a million Installs the chance of any two sharing a name is about 6 in 10^14.

`chart_values` is for agents and experts: maps merge key by key, any other value replaces this Package's value (Helm's rule). Afterwards the Package sets back the EULA, online mode, `enforce-secure-profile=false`, the server type (`PAPER`), the heap (`INIT_MEMORY=25%`, `MAX_MEMORY=65%`, no `MEMORY`, empty `jvmOpts` and `jvmXXOpts`), `overrideServerProperties`, the Connect endpoint and token, and the Connect plugin. The render fails with a message naming the value when `chart_values` sets one of the keys `extraDeploy`, `initContainers`, `sidecarContainers`, `extraPodSpec`, `extraVolumes`, `envFrom`, `mcbackup` or `image`, or one of these `extraEnv` names: `EULA`, `ONLINE_MODE`, `ENFORCE_SECURE_PROFILE`, `MEMORY`, `INIT_MEMORY`, `MAX_MEMORY`, `CONNECT_ENDPOINT`, `CONNECT_TOKEN`, `TYPE`, `VERSION`, `MOTD`, `MODE`, `DIFFICULTY`, `MAX_PLAYERS`, `OPS`, `MODRINTH_PROJECTS`, `PLUGINS`, `CUSTOM_SERVER_PROPERTIES`, `SKIP_SERVER_PROPERTIES`, `OVERRIDE_SERVER_PROPERTIES`, `JVM_OPTS`, `JVM_XX_OPTS`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`. Do not add a chart HTTPRoute, Ingress or Service port named `http` (for example through `minecraftServer.extraPorts`): the Install serves exactly one web address, its connect page, and a second one fails the render.

## Resources

The server requests 0.5 CPU and 1 GiB of memory, with no CPU limit (CPU throttling shows up as tick lag) and a 2.5 GiB memory limit. The JVM sizes its heap from that limit: 25 % at start and at most 65 %, about 1.6 GiB. That fits Akua's free trial server (cx23: 2 vCPU, 4 GB, 3720 MiB allocatable) next to the cluster's own components, which use about 420 MiB. Measured on a preview on 2026-12-03: an idle server with a fresh world uses about 920 MiB (JVM resident 941 MiB, cgroup peak 1.2 GiB) and the node 2.3 GiB of its 3.7 GiB. A 3 GiB limit would leave too little room on the trial server once the heap fills. It runs as an unprivileged user (UID 1000) with a read-only root filesystem, and gets 90 s to save the world when it stops.

## Publish

From this directory, with the Akua-owned publisher Workspace selected:

```sh
akua pkg check
akua pkg render    # with inputs.example.yaml
akua pkg publish
```

Then create a Product from the published version and a no-charge Offer for anyone signed in. Do not prefill `accept_minecraft_eula`. Say in the Product description that the server is listed publicly in the Minekube Connect server browser.

## Test

`//packages/cli/e2e:offer_trial_journey_test` (`src/journeys/OfferTrial.test.ts`) redeems the Offer as a brand-new person on a free trial server on a preview, reads the server address from the Install's page, and pings it the way a Minecraft client does until the answer carries the expected message of the day:

```sh
E2E_OFFER_TRIAL_INPUTS='{"offerId":"<offer>","values":{"accept_minecraft_eula":true},"responseText":"Server address","minecraft":{"port":25565,"motd":"A Paper server on Akua"}}'
```
