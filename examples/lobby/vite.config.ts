import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        "lobby": { platform: "velocity", entry: "proxy/velocity.ts" },
      },
      velocity: { version: "4.3.1" },
    }),
  ],
});
