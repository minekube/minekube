import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        "lobby-network": { platform: "velocity", entry: "network/velocity.ts" },
      },
    }),
  ],
});
