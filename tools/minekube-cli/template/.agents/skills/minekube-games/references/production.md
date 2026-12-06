# Running on a real server

The dev server runs on your machine. For players, your game runs on a server you own: a Kubernetes cluster from Akua (a free trial server, your own Linux server, or your own cluster). Everything there is code too: an Akua Package describes the server in typed KCL, and you change it like your game.

## The cluster

```sh
akua auth login
akua clusters create            # or create it in the dashboard at akua.dev/clusters
akua clusters get-credentials   # kubectl and helm work on it as cluster admin
```

A free trial server has 2 vCPU and 4 GB and pauses after 7 days. Your own Linux server joins with the command `akua clusters create-join-token` prints. `akua --help` lists the rest.

## The starting point: `akua-paper-server/`

[akua-paper-server/](akua-paper-server/) is a complete Akua Package for a Paper server. Read its [README](akua-paper-server/README.md) first: it explains every input, the resources, and why each limit is there. In short:

- `akua.toml` names the Package and its dependencies, pinned in `akua.lock`: the itzg `minecraft` Helm chart, typed Kubernetes schemas and the Gateway API's `HTTPRoute`. `.akua/crds/` is generated from them; don't edit it.
- `package.k` is the Package in KCL: typed inputs with checks (`Input`), the chart's values, and the resources it writes itself. A misspelled field or a wrong type fails the render with file and line.
- `inputs.example.yaml` holds sample inputs for a render.
- The server runs in online mode. Players join through Minekube Connect at `<endpoint>.play.minekube.net`, so it needs no open port. The Install's HTTPS address serves that address, and `<url>/address.txt` returns it alone, for agents.
- The person who installs the Package accepts the Minecraft EULA (`accept_minecraft_eula`). Never prefill or lock that input.

## Make it yours

1. Copy `akua-paper-server/` into your project, for example as `deploy/`, and give the Package your own name in `akua.toml`.
2. Change what your game needs: inputs and their checks, defaults, memory, plugins (`plugin_urls` takes https URLs of plugin jars). Keep the guarantees the README lists (EULA, online mode, the refused `chart_values` keys) unless you know why you drop one.
3. `akua pkg check`, then render it with the sample inputs (`akua pkg render --help`) and read what it writes.
4. `akua pkg publish` publishes a version; `akua installs create` installs it on your cluster; `akua installs get <install>` shows its address.

## Your game on it

On a server, the Minekube plugin for Paper (`minekube-paper-runtime.jar`) loads a game the same way `mk dev` installs it: the bundle at `plugins/Minekube/games/<id>.js`, where `<id>` is the bundle's name in `vite.config.ts`. So the Package needs two things: the plugin's jar among the server's plugins, and your game's bundle (`mk build .` writes it to `dist/<id>.js`) at that path, for example rendered into a ConfigMap and mounted there in `package.k`. After the Install starts, the server log says `Installed <id> (<revision>)`.

Test the same revision you played locally: the revision in the log is the first 8 hex digits of the bundle's SHA-256, so equal revisions are equal bundles.

## Rules

- **Code, not clicks.** Change the server through the Package and its inputs, never by hand on the cluster: a new version of the Package is the change, and installs update to it.
- **Ask before you spend.** Creating a cluster or a paid server, publishing, and installing are the user's decisions. Show what you will run and wait for a yes.
- **No Mojang assets.** Neither the Package nor your game ships Minecraft's jars, textures or logos; the server downloads them at its first start.
