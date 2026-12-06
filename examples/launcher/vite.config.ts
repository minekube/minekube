import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        launcher: { platform: "paper", entry: "src/game.ts" },
      },
      // The Paper version the launcher is built for: the one the dev server and packages/paper-types have.
      paper: { version: "26.3" },
      // `mk deploy` rolls the launcher out to every server of the network launcher; `mk deploy canary` to those
      // labeled channel=canary only. Name your own network here.
      targets: {
        prod: { network: "launcher", selector: "*" },
        canary: { network: "launcher", selector: "channel=canary" },
      },
    }),
  ],
});
