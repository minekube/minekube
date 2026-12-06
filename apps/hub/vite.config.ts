import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        hub: { platform: "paper", entry: "src/game.ts" },
      },
      // The Paper version of the hub's image (`infra`): the one the monorepo pins, which apps/paper-runtime/versions.json lists.
      paper: { version: "26.3" },
      // Minekube's hub, play.<domain>: every server of the network play. `infra/src/Hub.ts` deploys it to staging.
      targets: {
        hub: { network: "play", selector: "*" },
      },
    }),
  ],
});
