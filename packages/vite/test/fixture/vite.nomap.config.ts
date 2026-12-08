import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

/** The fixture's `game` bundle with `profile.sourcemap` off, to build it the other way. */
export default defineConfig({
  plugins: [
    minekube({
      bundles: { game: { platform: "paper", entry: "src/game.ts" } },
      paper: { version: "26.3", build: 273 },
      profile: { sourcemap: false },
      targets: { prod: { network: "fixture", selector: "*" } },
    }),
  ],
});
