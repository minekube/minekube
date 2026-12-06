import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        "browser-wall": { platform: "paper", entry: "src/game.ts" },
      },
      paper: { version: "26.3" },
    }),
  ],
});
