// The world renderer's cost in Bun, without a server: mounting the benchmark hall (about 100k blocks), a live change of
// 10k blocks, and a render that changes nothing. `bun apps/networks/hub/test/world/hall.bench.ts`.
import { Array, Effect } from "effect";
import { Renderer } from "effect/ui";
import * as Host from "../../src/world/Host.ts";
import { Hall, Message } from "./hall.ts";

const median = (values: ReadonlyArray<number>) => Array.sort(values, (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0))[Math.floor(values.length / 2)] ?? 0;

const program = Effect.gen(function* () {
  const flushes: Array<number> = [];
  for (const round of Array.range(1, 5)) {
    const world = Host.make(() => {});
    const started = performance.now();
    const root = yield* Renderer.mount(Hall, {}, world.container).pipe(
      Effect.provide([Renderer.layer(world.host), Renderer.slowPhases({ flush: "0 millis", onSlow: (slow) => slow.phase === "flush" && flushes.push(slow.duration) })]),
    );
    const mounted = performance.now() - started;
    const swaps: Array<number> = [];
    const idle: Array<number> = [];
    for (const _ of Array.range(1, 10)) {
      root.send(Message.Swap());
      yield* Effect.sleep("1 millis");
      swaps.push(flushes.at(-1) ?? 0);
      root.send(Message.Nothing());
      yield* Effect.sleep("1 millis");
      idle.push(flushes.at(-1) ?? 0);
    }
    yield* Effect.log(`round ${round}: mount ${mounted.toFixed(1)} ms, swap of 10k blocks ${median(swaps).toFixed(2)} ms, nothing changed ${median(idle).toFixed(3)} ms`);
  }
});

Effect.runFork(Effect.scoped(program));
