import { String } from "effect";
import { defineConfig } from "vite";

// `/daemon` reaches the local `mk daemon`, for pages that watch a client's world stream. Through the
// dev server rather than CORS, so that no other site can talk to the daemon.
export default defineConfig({
  server: {
    proxy: { "/daemon": { target: "http://127.0.0.1:4775", rewrite: (path) => String.replace(path, /^\/daemon/, "") } },
  },
});
