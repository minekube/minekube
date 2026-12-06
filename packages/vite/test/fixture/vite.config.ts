import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        game: { platform: "paper", entry: "src/game.ts" },
        "lobby-proxy": { platform: "velocity", entry: "src/lobby.ts" },
      },
      paper: { version: "26.3", build: 273 },
      velocity: { version: "4.3.1" },
      targets: { prod: { network: "fixture", selector: "*" } },
    }),
  ],
});
