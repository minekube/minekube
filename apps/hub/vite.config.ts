import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        hub: { platform: "minestom", entry: "src/game.ts" },
      },
      // The Minestom release of the hub's image (`infra`): the one the monorepo pins, which apps/minestom-runtime/versions.json lists.
      minestom: { version: "2026.12.07a-26.3" },
      // Minekube's hub, play.<domain>: every server of the network play, the one `infra/src/Hub.ts` runs at each stage.
      // mk dev and mk deploy talk to the Minekube API on this machine; mk deploy --api <url> to a stage's (AGENTS.md).
      targets: {
        hub: { network: "play", selector: "*" },
      },
      api: "local",
      // Locally as deployed: `mk dev` starts the Minestom dev server, which joins play at the local API, through the
      // local relay, and is that API's login server.
      dev: { join: "play", loginServer: true },
    }),
  ],
});
