import { localDaemon } from "@minekube/alchemy/DevSlot";
import { Effect, String } from "effect";
import { defineConfig } from "vite";

// `/daemon` reaches the local `mk daemon` (of the dev slot MINEKUBE_DEV_SLOT names), for pages that watch a client's
// world stream. Through the dev server rather than CORS, so that no other site can talk to the daemon.
export default defineConfig({
  server: {
    proxy: { "/daemon": { target: Effect.runSync(localDaemon), rewrite: (path) => String.replace(path, /^\/daemon/, "") } },
  },
});
