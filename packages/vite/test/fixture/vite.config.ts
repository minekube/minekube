import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        game: { platform: "paper", entry: "src/game.ts" },
        "lobby-proxy": { platform: "velocity", entry: "src/lobby.ts" },
      },
      targets: { prod: { network: "fixture", selector: "*" } },
    }),
  ],
});
