// The wall's browser half against a real Kitesurf, without Minecraft: two viewers open the test page in their own
// browser contexts, one clicks and the other scrolls, and each sees only their own change; then one goes to
// another page and back through the history the toolbar shows. Needs the Kitesurf
// container on 127.0.0.1:8787 (`docker run -d --name minekube-kitesurf --restart unless-stopped -p 127.0.0.1:8787:8787 ghcr.io/cloudflare/kitesurf:2026.12.2`).
// Local only.
import { expect, test } from "bun:test";
import { Effect, Ref, Stream } from "effect";
import { Socket } from "effect/socket";
import * as Browser from "./src/Browser.ts";
import { height, home, width } from "./src/BrowserWall.ts";
import { pageUrl } from "./src/page.ts";

const endpoint = "ws://127.0.0.1:8787/devtools/browser";

/** A viewer's page and the latest frame it drew, every frame acknowledged. */
const viewer = (name: string) =>
  Effect.gen(function* () {
    const target = yield* pageUrl(home, name);
    const page = yield* Browser.open(endpoint, target, width, height);
    const latest = yield* Ref.make({ png: "", count: 0 });
    yield* page.updates.pipe(
      Stream.runForEach((update) =>
        update._tag === "Frame"
          ? Effect.andThen(Ref.update(latest, ({ count }) => ({ png: update.png, count: count + 1 })), update.ack)
          : Effect.void
      ),
      Effect.forkScoped,
    );
    return { page, latest };
  });

/** The latest frame once the page drew none for half a second. */
const settled = (latest: Ref.Ref<{ readonly png: string; readonly count: number }>) =>
  Effect.gen(function* () {
    let before = yield* Ref.get(latest);
    for (;;) {
      yield* Effect.sleep("500 millis");
      const now = yield* Ref.get(latest);
      if (now.count === before.count && now.count > 0) return now;
      before = now;
    }
  }).pipe(Effect.timeout("10 seconds"));

test("two viewers drive their own pages", () =>
  Effect.gen(function* () {
    const alex = yield* viewer("Alex");
    const sam = yield* viewer("Sam");
    const alexFirst = yield* settled(alex.latest);
    const samFirst = yield* settled(sam.latest);
    expect(alexFirst.png).not.toBe(samFirst.png); // each greets its own viewer

    yield* alex.page.click(128, 74); // the button
    const alexClicked = yield* settled(alex.latest);
    expect(alexClicked.png).not.toBe(alexFirst.png);
    expect((yield* settled(sam.latest)).png).toBe(samFirst.png);

    yield* sam.page.scroll(128, 180, 64); // the list
    const samScrolled = yield* settled(sam.latest);
    expect(samScrolled.png).not.toBe(samFirst.png);
    expect((yield* settled(alex.latest)).png).toBe(alexClicked.png);

    // Sam goes to another page and back: the history says where Sam is, and whether there is a way back.
    const first = yield* sam.page.history;
    expect(first).toEqual({ url: first.url, title: "Home", back: false, forward: false });
    yield* sam.page.navigate("data:text/html,<title>Second</title>second page");
    yield* settled(sam.latest);
    const second = yield* sam.page.history;
    expect(second).toEqual({ url: "data:text/html,<title>Second</title>second page", title: "Second", back: true, forward: false });
    yield* sam.page.go("back");
    yield* settled(sam.latest);
    const backAgain = yield* sam.page.history;
    expect(backAgain).toEqual({ ...first, forward: true });
  }).pipe(Effect.scoped, Effect.provide(Socket.layerWebSocketConstructorGlobal), Effect.runPromise), 60_000);
