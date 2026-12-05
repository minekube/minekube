# Paper server: a server for Minecraft: Java Edition, as an Akua Package.
#
# NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
#
# The server is the itzg `minecraft` Helm chart (MIT) running the public itzg/minecraft-server image
# (Apache-2.0) with TYPE=PAPER. At its first start the image downloads Paper from PaperMC, the
# Minekube Connect plugin (MIT) from Modrinth, and Paper downloads the Minecraft server from Mojang.
# This Package and Akua distribute none of them. The person who installs it accepts the Minecraft
# EULA themselves (`accept_minecraft_eula`); without that acceptance the Install does not render.
#
# Players join through Minekube Connect at `<endpoint>.play.minekube.net`: the plugin opens an
# outbound tunnel, so the server needs no open port. The Install's HTTPS address shows that address.
import akua.ctx
import regex
import charts.minecraft
import k8s.api.apps.v1 as apps
import k8s.api.core.v1 as core
import crds.gateway_api.gateway_networking_k8s_io.v1 as gateway

# itzg/minecraft-server 2026.11.1 (Java 25), multi-arch index.
_server_image = {
    repository = "itzg/minecraft-server"
    tag = "2026.11.1-java25@sha256:0634ff76eee896c7e9760a35117d24fad394857d10bc8c1d9bc7f7ff7deef3c2"
    pullPolicy = "IfNotPresent"
}

# Minekube Connect plugin 0.16.0 for Paper, Spigot and Bukkit: a Modrinth version id, which pins
# the file and skips Modrinth's game-version match.
_connect_plugin = "minekube-connect:qQOM30Zk"
# busybox 1.37.0 (musl), multi-arch index: serves the connect page.
_page_image = "busybox:1.37.0-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478"

# What chart_values sets that this Package refuses. A schema rather than module-level names: an
# Install renders this Package through an import stub that keeps only its schemas and imports, and
# Input's check runs there too.
schema Refused[values: {str:any}]:
    # Keys that would bypass what this Package guarantees: extra manifests, containers, volumes and
    # environment sources, backups, and the image.
    chart_keys: [str] = ["extraDeploy", "initContainers", "sidecarContainers", "extraPodSpec", "extraVolumes", "envFrom", "mcbackup", "image"]

    # Environment this Package controls (its values set it, or it would change the heap or JVM): chart_values.extraEnv must not set it. extraEnv
    # entries come last in the container and the last duplicate wins, and duplicates fail a server-side apply.
    locked_env: [str] = [
        "EULA"
        "ONLINE_MODE"
        "ENFORCE_SECURE_PROFILE"
        "MEMORY"
        "INIT_MEMORY"
        "MAX_MEMORY"
        "CONNECT_ENDPOINT"
        "CONNECT_TOKEN"
        "TYPE"
        "VERSION"
        "MOTD"
        "MODE"
        "DIFFICULTY"
        "MAX_PLAYERS"
        "OPS"
        "MODRINTH_PROJECTS"
        "PLUGINS"
        "CUSTOM_SERVER_PROPERTIES"
        "SKIP_SERVER_PROPERTIES"
        "OVERRIDE_SERVER_PROPERTIES"
        "JVM_OPTS"
        "JVM_XX_OPTS"
        "JAVA_TOOL_OPTIONS"
        "JDK_JAVA_OPTIONS"
        "_JAVA_OPTIONS"
    ]
    keys: [str] = [k for k in values if k in chart_keys]
    env: [str] = [k for k in values.extraEnv if k in locked_env] if typeof(values.extraEnv) == "dict" else []

schema Input:
    """A Paper server for Minecraft: Java Edition that players join through Minekube Connect. The address is <name>.play.minekube.net, where <name> is connect_endpoint or else the first 16 characters of the Install ID after inst_; the Install's web address shows it and serves it at /address.txt. Your server is listed publicly in the Minekube Connect server browser. Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft."""
    namespace: str = "default"
    """The Install's namespace, provided by Akua."""

    release_name: str = "paper"
    """A name unique to the Install, provided by Akua."""

    primary_url: str = ""
    """The Install's HTTPS address, provided by Akua (empty without a route)."""

    @ui(order=10, group="License", widget="checkbox")
    accept_minecraft_eula: bool
    """I have read and accept the Minecraft End User License Agreement (https://aka.ms/MinecraftEULA). The server starts only after you accept it."""

    @ui(order=20, group="Server", placeholder="A Paper server on Akua")
    motd: str = "A Paper server on Akua"
    """The message players see under the server's name in their server list."""

    @ui(order=30, group="Server")
    game_mode: "survival" | "creative" | "adventure" = "survival"
    """The game mode new players start in."""

    @ui(order=40, group="Server")
    difficulty: "peaceful" | "easy" | "normal" | "hard" = "easy"
    """The world's difficulty."""

    @ui(order=50, group="Server")
    max_players: int = 10
    """How many players can be online at the same time (1 to 50)."""

    @ui(order=60, group="Server", placeholder="Steve, Alex")
    operators: str = ""
    """Minecraft usernames that get operator rights, separated by commas."""

    @ui(order=70, group="Connect", placeholder="my-server")
    connect_endpoint: str = ""
    """The name in your server's address, <name>.play.minekube.net. 4 to 16 lowercase letters, digits and hyphens, starting and ending with a letter or digit. Empty uses the first 16 characters of the Install's ID. A name another server already uses is refused by Connect."""

    @ui(order=80, group="Connect", advanced=True, sensitive=True, widget="password")
    connect_token: str = ""
    """Only to keep a name this server registered before, for example after reinstalling: the token from plugins/connect/token.json of the old server. Empty creates a new token on the first start."""

    @ui(order=90, group="Plugins", advanced=True)
    modrinth_projects: [str] = []
    """More plugins from Modrinth, as project slugs or slug:versionId, for example luckperms or chunky:<versionId>."""

    @ui(order=100, group="Plugins", advanced=True)
    plugin_urls: [str] = []
    """Plugin jar files the server downloads at start, as https URLs."""

    @ui(order=110, group="Advanced", advanced=True)
    minecraft_version: str = "26.3"
    """The Minecraft: Java Edition version Paper runs. Players need the same version."""

    @ui(order=120, group="Advanced", advanced=True)
    memory_limit: "2Gi" | "2560Mi" | "3Gi" | "4Gi" | "6Gi" = "2560Mi"
    """The server's memory limit. Java gets 65 % of it as heap. The default fits Akua's free trial server; choose more only on a bigger server."""

    @ui(order=130, group="Advanced", advanced=True)
    chart_values: {str:any} = {}
    """For agents and experts: values for the itzg minecraft chart 5.4.1 (https://github.com/itzg/minecraft-server-charts/blob/d3673df2b38544d5f9a08651e396efb9f08e61fd/charts/minecraft/values.yaml), merged over this Package's values. The EULA, online mode, secure profiles, the server type (PAPER), the heap and JVM options, server.properties overriding and the Connect plugin are always set back. Refused, failing the render: the keys extraDeploy, initContainers, sidecarContainers, extraPodSpec, extraVolumes, envFrom, mcbackup and image, and these extraEnv names: EULA, ONLINE_MODE, ENFORCE_SECURE_PROFILE, MEMORY, INIT_MEMORY, MAX_MEMORY, CONNECT_ENDPOINT, CONNECT_TOKEN, TYPE, VERSION, MOTD, MODE, DIFFICULTY, MAX_PLAYERS, OPS, MODRINTH_PROJECTS, PLUGINS, CUSTOM_SERVER_PROPERTIES, SKIP_SERVER_PROPERTIES, OVERRIDE_SERVER_PROPERTIES, JVM_OPTS, JVM_XX_OPTS, JAVA_TOOL_OPTIONS, JDK_JAVA_OPTIONS, _JAVA_OPTIONS. Do not add a chart HTTPRoute, Ingress or Service port named http: the Install serves exactly one web address, its connect page, and a second one fails the render."""

    check:
        accept_minecraft_eula, "Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) to start the server."
        1 <= max_players <= 50, "max_players must be between 1 and 50"
        regex.match(minecraft_version, r"^[0-9]+\.[0-9]+(\.[0-9]+)?$"), "minecraft_version must be a release version such as 26.3"
        regex.match(operators, r"^[A-Za-z0-9_, ]*$"), "operators: Minecraft usernames separated by commas"
        # A DNS label under play.minekube.net that Connect also accepts as a server name.
        not connect_endpoint or regex.match(connect_endpoint, r"^[a-z0-9][a-z0-9-]{2,14}[a-z0-9]$"), "connect_endpoint: 4 to 16 lowercase letters, digits and hyphens, starting and ending with a letter or digit"
        all p in modrinth_projects {regex.match(p, r"^[A-Za-z0-9_.-]+(:[A-Za-z0-9]+)?$")}, "modrinth_projects: Modrinth project slugs, optionally slug:versionId"
        all u in plugin_urls {regex.match(u, r"^https://[^\s,]+$")}, "plugin_urls: https URLs without commas"
        typeof(chart_values.extraEnv or {}) == "dict", "chart_values.extraEnv must be a map of variable names to values"
        not Refused(chart_values).keys, "chart_values must not set ${', '.join(Refused(chart_values).keys)}: this Package allows no extra manifests, containers, volumes, environment sources, backups or other image"
        not Refused(chart_values).env, "chart_values.extraEnv must not set ${', '.join(Refused(chart_values).env)}: this Package controls them (the EULA, online mode, heap and JVM options, Connect, plugins and server.properties)"

input: Input = ctx.input()

_name = input.release_name
_page = "${_name}-connect"
# Connect accepts at most 16 characters; the release name is inst-<Install ID>, a random base36 ID.
_endpoint = input.connect_endpoint or _name.removeprefix("inst-")[:16:]
assert regex.match(_endpoint, r"^[a-z0-9][a-z0-9-]{2,14}[a-z0-9]$"), "The Connect endpoint '${_endpoint}', derived from the release name, is not 4 to 16 lowercase letters, digits and hyphens starting and ending with a letter or digit: set connect_endpoint"
_address = "${_endpoint}.play.minekube.net"
_labels = {
    "app.kubernetes.io/name" = "paper-server"
    "app.kubernetes.io/instance" = _name
}
_page_labels = {**_labels, "app.kubernetes.io/component" = "connect-page"}
_operators = ",".join([o.strip() for o in input.operators.split(",") if o.strip()])
_hostname = input.primary_url.split("://")[1].split("/")[0].split(":")[0] if input.primary_url else ""

_metadata = lambda name: str, labels: {str:str} {
    {name = name, namespace = input.namespace, labels = labels}
}

# The world's volume, named as in 0.1.x so an upgraded Install keeps its world. The chart mounts it
# as an existing claim instead of creating its own.
_data = core.PersistentVolumeClaim {
    metadata = _metadata("${_name}-data", {**_labels, "app.kubernetes.io/component" = "server"})
    spec = {
        accessModes = ["ReadWriteOnce"]
        resources.requests.storage = "10Gi"
    }
}

_token_secret = "${_name}-connect-token"
_token = [core.Secret {
    metadata = _metadata(_token_secret, _labels)
    type = "Opaque"
    stringData.token = input.connect_token
}] if input.connect_token else []

_values = {
    image = _server_image
    resources = {
        requests = {cpu = "500m", memory = "1Gi"}
        # No CPU limit: throttling shows as tick lag, and the server may use both cores.
        limits.memory = input.memory_limit
    }
    # The first start downloads Paper and the plugin and creates the world: up to 15 minutes.
    startupProbe = {enabled = True, periodSeconds = 5, failureThreshold = 180}
    # The server saves the world on stop; the image waits up to 60 s for that.
    terminationGracePeriodSeconds = 90
    # The same user and group as 0.1.x, so an upgraded world stays writable.
    podSecurityContext = {
        runAsNonRoot = True
        runAsUser = 1000
        runAsGroup = 1000
        fsGroup = 1000
        seccompProfile.type = "RuntimeDefault"
    }
    persistence.dataDir = {enabled = True, existingClaim = "${_name}-data"}
    minecraftServer = {
        type = "PAPER"
        version = input.minecraft_version
        motd = input.motd
        gameMode = input.game_mode
        difficulty = input.difficulty
        maxPlayers = input.max_players
        ops = _operators
        modrinth.projects = input.modrinth_projects
        pluginUrls = input.plugin_urls
    }
    extraEnv.TZ = "UTC"
}

# Helm's merge: maps merge key by key, any other value replaces. Five levels cover the chart's values.
_keys = lambda a: {str:any}, b: {str:any} -> [str] {
    [*[k for k in a], *[k for k in b if k not in a]]
}
_override = lambda a: {str:any}, b: {str:any} -> {str:any} {
    {k: b[k] if k in b else a[k] for k in _keys(a, b)}
}
_deeper = lambda merge: any -> any {
    lambda a: {str:any}, b: {str:any} -> {str:any} {
        {k: (merge(a[k], b[k]) if typeof(a[k]) == "dict" and typeof(b[k]) == "dict" else b[k]) if k in b else a[k] for k in _keys(a, b)}
    }
}
_merge = _deeper(_deeper(_deeper(_deeper(_override))))

# The check above refuses these values. KCL may render the chart before it runs the check, so they
# are also left out here: the check's message is then the render's only error.
_refused = Refused(input.chart_values)
_chart_env = input.chart_values.extraEnv if typeof(input.chart_values.extraEnv) == "dict" else {}
_chart_values = {
    **{k: v for k, v in input.chart_values if k not in _refused.chart_keys and k != "extraEnv"}
    extraEnv = {k: v for k, v in _chart_env if k not in _refused.locked_env}
}
_merged = _merge(_values, _chart_values)
_merged_modrinth = (_merged.minecraftServer or {}).modrinth or {}

_package_env = {
    # The image sizes the heap from the memory limit.
    INIT_MEMORY = "25%"
    MAX_MEMORY = "65%"
    CONNECT_ENDPOINT = _endpoint
    CONNECT_TOKEN = {
        valueFrom.secretKeyRef = {name = _token_secret, key = "token"}
    } if input.connect_token else None
}
_server_values = {
    **_merge(_merged, {
        image = _server_image
        minecraftServer = {
            # The person who installs accepted the EULA (check above).
            eula = "TRUE"
            # Paper, which loads the Connect plugin.
            type = "PAPER"
            # Only players with a genuine Minecraft account join (Minecraft Usage Guidelines).
            onlineMode = True
            # Connect hands players to the server without a chat-signing key.
            enforceSecureProfile = False
            # No fixed heap: INIT_MEMORY and MAX_MEMORY derive it from the memory limit.
            memory = None
            jvmOpts = ""
            jvmXXOpts = ""
            # server.properties follows the values above on every start.
            overrideServerProperties = True
            # Players join through the Connect plugin, so it always loads.
            modrinth.projects = [_connect_plugin, *[p for p in (_merged_modrinth.projects or []) if not p.startswith("minekube-connect")]]
        }
    })
    extraEnv = {
        **(_merged.extraEnv or {})
        **{k: v for k, v in _package_env if v != None}
    }
}

_server = minecraft.template(minecraft.TemplateOpts {
    values = _server_values
    release = _name
    namespace = input.namespace
})

# The connect page: the address for people (index.html) and, as one line, for their agents (address.txt).
_page_files = core.ConfigMap {
    metadata = _metadata(_page, _page_labels)
    data = {
        "index.html" = """\
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your Paper server</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#111;background:#fff}
code{font-size:1.4rem;background:#f2f2f2;padding:.2rem .5rem;border-radius:.3rem;overflow-wrap:anywhere}
small{color:#555}
@media (prefers-color-scheme:dark){body{color:#eee;background:#111}code{background:#222}small{color:#aaa}}
</style>
</head>
<body>
<h1>Your Paper server</h1>
<p>Server address:</p>
<p><code id="address">${_address}</code></p>
<ol>
<li>Open Minecraft: Java Edition ${input.minecraft_version}.</li>
<li>Choose <b>Multiplayer</b>, then <b>Add Server</b>.</li>
<li>Paste the server address and join.</li>
</ol>
<p>The first start downloads Paper and creates the world. That takes a few minutes before the server answers.</p>
<p>Players reach the server through <a href="https://connect.minekube.com">Minekube Connect</a>, and it is listed publicly in the Minekube Connect server browser.</p>
<p><small>NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT. You accepted the <a href="https://aka.ms/MinecraftEULA">Minecraft EULA</a> for this server. Paper is made by <a href="https://papermc.io">PaperMC</a>.</small></p>
</body>
</html>
"""
        "address.txt" = "${_address}\n"
    }
}

_page_deployment = apps.Deployment {
    metadata = _metadata(_page, _page_labels)
    spec = {
        replicas = 1
        selector.matchLabels = _page_labels
        template = {
            metadata.labels = _page_labels
            spec = {
                automountServiceAccountToken = False
                securityContext = {runAsNonRoot = True, runAsUser = 65534, runAsGroup = 65534, seccompProfile.type = "RuntimeDefault"}
                containers = [{
                    name = "page"
                    image = _page_image
                    command = ["httpd", "-f", "-p", "8080", "-h", "/www"]
                    ports = [{name = "http", containerPort = 8080, protocol = "TCP"}]
                    resources = {
                        requests = {cpu = "10m", memory = "16Mi"}
                        limits.memory = "64Mi"
                    }
                    readinessProbe = {httpGet = {path = "/", port = 8080}, periodSeconds = 5}
                    securityContext = {allowPrivilegeEscalation = False, readOnlyRootFilesystem = True, capabilities.drop = ["ALL"]}
                    volumeMounts = [{name = "www", mountPath = "/www", readOnly = True}]
                }]
                volumes = [{name = "www", configMap.name = _page}]
            }
        }
    }
}

_page_service = core.Service {
    metadata = _metadata(_page, _page_labels)
    spec = {
        selector = _page_labels
        ports = [{name = "http", port = 80, targetPort = 8080, protocol = "TCP"}]
    }
}

_route = gateway.HTTPRoute {
    metadata = {**_metadata(_page, _page_labels), annotations = {"routing.akua.dev/output-name" = "connect"}}
    spec = {
        if _hostname:
            hostnames = [_hostname]
        rules = [{backendRefs = [{name = _page, port = 80}]}]
    }
}

resources = [_data, *_token, *_server, _page_files, _page_deployment, _page_service, _route]
