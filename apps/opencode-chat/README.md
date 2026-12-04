# OpenCode chat for Paper

OpenCode chat is a local Minecraft mode. Use `/opencode` to enter. Type in the normal chat box and replies appear privately in your chat. Use `/opencode leave` to return to regular Minecraft chat. Each entry starts a new OpenCode conversation on its first message.

The Paper plugin captures and delivers chat. The Bun bridge talks to the local OpenCode V2 service using its Effect client. The bridge submits plain text to a new session with tool permissions denied and displays only the assistant's text. The conversation remains in OpenCode so you can read it there afterwards.

## Run locally

Use Paper 1.21.11 with Java 21 or later, Gradle, Bun, and a running OpenCode V2 background service with a working model. Run OpenCode, Bun, and Paper on the same machine.

```sh
bun install --frozen-lockfile
gradle -p apps/opencode-chat/paper jar
```

Install `paper/build/libs/minekube-opencode-chat.jar` from this app in the Paper server's `plugins/` directory. Do this before starting Paper. Set the same `MINEKUBE_OPENCODE_CHAT_TOKEN` in both the Paper and bridge environments. Generate a random secret with `openssl rand -hex 32`.

The following starts the bridge from the repository root. Start the Paper server with the same exported token.

```sh
export MINEKUBE_OPENCODE_CHAT_TOKEN="$(openssl rand -hex 32)"
bun run --cwd apps/opencode-chat dev
```

The bridge accepts requests only on `127.0.0.1:8799`. To change the port, set `MINEKUBE_OPENCODE_CHAT_PORT` for both processes. Set `MINEKUBE_OPENCODE_CHAT_DIRECTORY` to choose a different OpenCode working directory. To choose a model, set `model` to `provider/model` in that directory's `opencode.json`.

After you join Minecraft, run `opencode allow <player>` in the **Paper server console**. This authorizes that connection only. A reconnect requires a new grant. While private chat is on, a busy or unavailable bridge does not send your message to public chat. Other installed Paper plugins that inspect chat events can still see the event, so use this on a trusted local server.
