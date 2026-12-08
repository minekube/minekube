import { cloudflare } from "@cloudflare/vite-plugin";
import { issuer, minekube, type Options } from "@minekube/vite";
import { defineConfig, loadEnv } from "vite";

// One Vite project, two plugins: Cloudflare's builds and runs the friends Worker (worker/), Minekube's the lobby
// bundle (src/). `vite dev` runs the Worker in workerd and installs the bundle on the dev server on every save;
// `vite build` builds both into dist/. Everything about both is here: there is no wrangler file, and the
// `dist/friends/wrangler.json` the build writes is what `wrangler deploy` deploys.
const project = {
  bundles: { friends: { platform: "paper", entry: "src/game.ts" } },
  paper: { version: "26.3" },
  // `mk server` started here puts the dev server into this network at the local Minekube API: it gets instance tokens.
  dev: { join: "friends" },
} satisfies Options;

const development: Record<string, string> = { FRIENDS_BACKEND: "http://localhost:8787", FRIENDS_NETWORK: project.dev.join };

export default defineConfig(({ mode }) => {
  // The Worker's URL and the network whose servers may call it: FRIENDS_BACKEND and FRIENDS_NETWORK, from the
  // environment or the mode's .env file (.env.production). In development the Worker on this machine and the network
  // the dev server joins.
  const env = { ...(mode === "development" ? development : {}), ...loadEnv(mode, import.meta.dirname, "FRIENDS_") };
  const backend = env["FRIENDS_BACKEND"];
  const network = env["FRIENDS_NETWORK"];
  if (backend === undefined || network === undefined) {
    throw new Error(`Set FRIENDS_BACKEND (the Worker's URL) and FRIENDS_NETWORK (your network) in .env.${mode}: see README.md`);
  }
  return {
    // On 127.0.0.1, where a server's Java looks for localhost: Node may listen on ::1 alone, and Java tries only one.
    server: { host: "127.0.0.1", port: Number(new URL(backend).port || 8787), strictPort: true },
    // The bundle reads FRIENDS_BACKEND as import.meta.env.FRIENDS_BACKEND, to connect to the Worker there.
    envPrefix: "FRIENDS_",
    plugins: [
      cloudflare({
        config: {
          name: "friends",
          main: "worker/index.ts",
          compatibility_date: "2026-11-01",
          // The Worker trusts the network's issuer, at the Minekube API the project uses, and its own URL as the
          // audience.
          vars: { ISSUER: issuer(project, { network, mode }), AUDIENCE: backend },
          // One Durable Object holds the friends; its storage is SQLite, as every new class's should be.
          durable_objects: { bindings: [{ name: "FRIENDS", class_name: "FriendsObject" }] },
          migrations: [{ tag: "v1", new_sqlite_classes: ["FriendsObject"] }],
        },
      }),
      minekube(project),
    ],
  };
});
