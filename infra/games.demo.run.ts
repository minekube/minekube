import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect, Path } from "effect";

export default Alchemy.Stack(
  "MinekubeGamesDemo",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const token = yield* Config.Redacted("MINEKUBE_GAMES_TOKEN");
    const adapterUrl = yield* Config.String("MINEKUBE_GAMES_ADAPTER_URL").pipe(
      Config.withDefault("http://127.0.0.1:8788"),
    );
    const port = yield* Config.Port("MINEKUBE_GAMES_WORKER_PORT").pipe(Config.withDefault(8787));
    const game = yield* Config.Literals(["sign", "survival"], "MINEKUBE_GAMES_DEMO").pipe(Config.withDefault("sign"));
    const record = yield* Config.Boolean("MINEKUBE_GAMES_RECORD").pipe(Config.withDefault(false));
    const worker = yield* Cloudflare.Worker("GamesDemo", {
      main: path.resolve(import.meta.dirname, "../apps/games-demo/src/worker.ts"),
      workersDev: false,
      compatibility: { date: "2026-11-02" },
      dev: { host: "127.0.0.1", port, strictPort: true },
      env: {
        MINEKUBE_GAMES_TOKEN: token,
        MINEKUBE_GAMES_ADAPTER_URL: adapterUrl,
        MINEKUBE_GAMES_DEMO: game,
        MINEKUBE_GAMES_RECORD: String(record),
      },
    });
    return { workerUrl: worker.url };
  }),
);
