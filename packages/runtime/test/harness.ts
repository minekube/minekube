// testharness.js, as far as the vendored web-platform-tests in `wpt/` use it, on bun:test: each WPT test
// becomes a Bun test. `run` evaluates a WPT file with the given globals in place of the runtime's own, so the
// polyfills are what is tested, not Bun's built-in classes.
import { describe, expect, test } from "bun:test";
import { Array, Deferred, Effect, Exit, Record } from "effect";

interface Test {
  step_func<A extends unknown[]>(body: (...args: A) => unknown): (...args: A) => unknown;
  step_func_done<A extends unknown[]>(body?: (...args: A) => unknown): (...args: A) => unknown;
  step_timeout(body: () => void, milliseconds: number): void;
  unreached_func(message: string): () => void;
  add_cleanup(cleanup: () => void): void;
  done(): void;
}

/** One WPT test's context; `finished` settles when an async test calls `done`, or a step throws. */
const context = () => {
  const cleanups: (() => void)[] = [];
  // The first of `done` and a failing step settles the test.
  const finished = Deferred.makeUnsafe<void>();
  const resolve = () => void Deferred.doneUnsafe(finished, Exit.void);
  const reject = (error: unknown) => void Deferred.doneUnsafe(finished, Exit.die(error));
  const step =
    <A extends unknown[]>(body: (...args: A) => unknown, then?: () => void) =>
    (...args: A) => {
      try {
        const result = body(...args);
        then?.();
        return result;
      } catch (error) {
        reject(error);
        return undefined;
      }
    };
  const t: Test = {
    step_func: (body) => step(body),
    step_func_done: (body) => step(body ?? (() => undefined), resolve),
    step_timeout: (body, milliseconds) => void Effect.runFork(Effect.andThen(Effect.sleep(milliseconds), Effect.sync(step(body)))),
    unreached_func: (message) => () => reject(new Error(message)),
    add_cleanup: (cleanup) => void cleanups.push(cleanup),
    done: () => resolve(),
  };
  const cleanup = () => Array.forEach(cleanups, (run) => run());
  return { t, finished, cleanup };
};

const harness = {
  // Each body gets the test as its argument and as `this`, as testharness gives it.
  test: (body: (this: Test, t: Test) => void, name: string) =>
    test(name, () => {
      const { t, cleanup } = context();
      try {
        body.call(t, t);
      } finally {
        cleanup();
      }
    }),
  async_test: (body: (this: Test, t: Test) => void, name: string) =>
    test(name, () => {
      const { t, finished, cleanup } = context();
      body.call(t, t);
      return Effect.runPromise(Deferred.await(finished).pipe(Effect.ensuring(Effect.sync(cleanup))));
    }),
  promise_test: (body: (this: Test, t: Test) => Promise<unknown>, name: string) =>
    test(name, () => {
      const { t, cleanup } = context();
      return Effect.runPromise(Effect.promise(() => body.call(t, t)).pipe(Effect.ensuring(Effect.sync(cleanup))));
    }),
  assert_equals: (actual: unknown, expected: unknown, description?: string) => expect(actual, description).toBe(expected),
  assert_not_equals: (actual: unknown, expected: unknown, description?: string) => expect(actual, description).not.toBe(expected),
  assert_true: (actual: unknown, description?: string) => expect(actual, description).toBe(true),
  assert_false: (actual: unknown, description?: string) => expect(actual, description).toBe(false),
  assert_array_equals: (actual: ArrayLike<unknown>, expected: ArrayLike<unknown>, description?: string) =>
    expect(Array.Array.from(actual), description).toEqual(Array.Array.from(expected)),
  assert_nested_array_equals: (actual: unknown, expected: unknown, description?: string) => expect(actual, description).toEqual(expected),
  assert_throws_js: (type: new (...args: never[]) => Error, body: () => void) => expect(body).toThrow(type),
  assert_throws_dom: (name: string, body: () => void) => {
    let thrown: unknown;
    try {
      body();
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe(name);
  },
  assert_throws_exactly: (value: unknown, body: () => void) => {
    let thrown: unknown;
    try {
      body();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(value);
  },
  assert_unreached: (message: string) => {
    throw new Error(message);
  },
  promise_rejects_js: (_t: Test, type: new (...args: never[]) => Error, promise: Promise<unknown>) =>
    expect(promise).rejects.toThrow(type),
  // File-level setup runs at once; `done` ends a file, which here ends by itself.
  setup: (body: unknown) => (typeof body === "function" ? (body as () => void)() : undefined),
  done: () => undefined,
  // A worker's scope: no XHR, no window.
  self: { GLOBAL: { isWindow: () => false, isWorker: () => true, isShadowRealm: () => false } },
};

/** Runs every `*.any.js` of `folder` with `globals`, each file a `describe`; tests whose name `skip` matches are skipped. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a test file's entry: it defines bun:test suites, with nothing to pipe.
export const run = (folder: string, globals: Record.ReadonlyRecord<string, unknown>, skip: (name: string) => boolean = () => false) => {
  const unless =
    <F extends (body: never, name: string) => unknown>(define: F) =>
    (body: Parameters<F>[0], name: string | undefined) => {
      // testharness names an unnamed test after its file.
      const named = name ?? "(unnamed)";
      return skip(named) ? test.skip(named, () => {}) : define(body, named);
    };
  for (const file of [...new Bun.Glob("*.any.js").scanSync(folder)].sort()) {
    describe(file, () => Effect.runPromise(Effect.gen(function* () {
      const source = yield* Effect.promise(() => Bun.file(`${folder}/${file}`).text());
      const scope = {
        ...harness,
        test: unless(harness.test),
        async_test: unless(harness.async_test),
        promise_test: unless(harness.promise_test),
        ...globals,
      };
      // oxlint-disable-next-line typescript/no-implied-eval -- runs the WPT file as it is, with our classes as its globals
      new Function(...Record.keys(scope), source)(...Record.values(scope));
    })));
  }
};
