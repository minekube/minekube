# GraalJS sandboxing spike (polyglot 25.6.5.1)

Date: 2026-12-10. Machine: Apple M4 Pro (12 cores, 48 GB), macOS 27.0.1 arm64. The spike's code was not kept; the excerpts below are what worked, and the test names (Q2 to Q9) refer to the questions.

## Versions used

| What | Version | Source |
|---|---|---|
| `polyglot`, `js-community`, `js` | **25.6.5.1** (2026-11-24, newest) | Maven Central |
| `js-isolate-community` | **25.6.5.1**. Exists only for 25.1.3, 25.2.4, 25.3.4.1, 25.4.4.1.1, 25.5.5.0.3 and 25.6.5.1, **not for 25.0.x** | Maven Central |
| JDK for all 25.6.5.1 runs | GraalVM CE 25.6.5.1 (`25.0.5.1`, `jvmci-25.6-b29`), sha256 verified | graalvm-ce-builds release `graal-25.6.5.1` |
| Effect bundle | effect 4.2.1, `bun build --target=browser` (bun 1.4.4) | `bundle/` |
| Paper (Q9) | `paper-api:26.3.build.273-stable` | repo.papermc.io |

Maven Central now has two release lines:
- **25.0.x:** the LTS patch line (latest 25.0.5.1).
- **25.N.x:** a monthly feature line (25.1.3 in June through 25.6.5.1 in November).

The Community isolate and the Community `sandbox.*` limits exist only on the feature line.

**JIT:** 25.6.5.1 on the local Oracle GraalVM 25.0.5 prints `fallback runtime that does not support runtime compilation ... Version check failed. Your Java runtime '25.0.5+9-LTS-jvmci-b01' with compiler version '25.0.5' is incompatible with polyglot version '25.6.5.1'.` Putting jargraal 25.6.5.1 on that JDK's upgrade module path is also refused: `minimum JVMCI API version required by Graal: 25.0.5+9-LTS-jvmci-b01 < 25.0.5.1+4-jvmci-25.6-b29`.

On GraalVM CE 25.6.5.1, `engine.TraceCompilation` shows Tier 1 and Tier 2 compilations of every benchmark loop and no fallback warning. Stock OpenJDK 25 (Temurin) was not tested.

## Q2. CONSTRAINED + allowlist without annotations: partial

Tests: `src/Q2.java`, `src/Q2b.java`, `src/Q2c.java`, `src/Q2d.java`.

**Accepted** (each on a fresh engine):
- `HostAccess.newBuilder(HostAccess.CONSTRAINED)` + `allowAccess(Method/Field/Constructor)`. Allowed members work: calls, field read and write, static fields, and `new`.
- `allowHostClassLookup(predicate)` + `Java.type`, and `hostClassLoader`.
- `allowCreateThread`, `allowPolyglotAccess(ALL)`, `allowExperimentalOptions`, `allowValueSharing`, `methodScoping(true)`.
- List, Iterable, Iterator, Map, Array, Buffer and BigInteger access.
- **Our `targetTypeMapping(Value -> interface)` proxy and the `Number -> Float` mapping**, both working (`listen` gives `joined`, `apply(x => x*10, 7)` gives `70`, `takeFloat(1.5)` gives `3`).

**Rejected**, with these messages (each after the prefix `The validation for the given sandbox policy CONSTRAINED failed.`):

| Setting | Message (after the prefix) |
|---|---|
| `HostAccess.ALL`, today's access, `allowPublicAccess(true)` | `...allowPublicAccess(boolean) set to true, but ... must not be set to true.` |
| `allowPublicAccess(Predicate<Member>)` | `...allowPublicAccess(Predicate) configured, but ... must not be configured.` |
| `allowAccessInheritance(true)` | `...allowAccessInheritance(boolean) set to true, but ... must not be set to true.` |
| `HostAccess.newBuilder()` not derived from CONSTRAINED, or `allowMutableTargetMappings(EXECUTABLE_TO_JAVA_INTERFACE/ARRAY_TO_JAVA_LIST)` | `...allows host object mappings of mutable target types, but it must not be enabled.` |
| `allowAllImplementations(true)` / `allowAllClassImplementations(true)`, `allowHostClassLoading`, `allowAllAccess`, `allowNativeAccess` | `... must not be set to true.` |
| `allowIO(IOAccess.ALL)` | `...allows access to the host file system, but access to the host file system must be disabled.` |
| No `out`/`err` set | `Builder uses the standard output stream, but the output must be redirected.` |
| Engine not CONSTRAINED | `The engine and context must have the same SandboxPolicy.` |

What JS sees for a member that isn't allowed:
- Method call: `TypeError: invokeMember (secret) on Api failed due to: Unknown identifier: secret`, and `typeof api.secret === 'undefined'`. `getClass()` is unknown too.
- Class the predicate refuses: `TypeError: Access to host class java.io.File is not allowed or does not exist.`
- An allowed method may return any object (for example a `Runtime`), but that object's methods stay unreachable unless allowlisted.

**Gaps:**
1. **`allowImplementations` has no effect.** JS functions converted to Java interfaces by GraalJS itself use `EXECUTABLE_TO_JAVA_INTERFACE`, which CONSTRAINED forbids. Every call fails with `Cannot convert '() => { r++ }'(language: JavaScript, type: Function) to Java type 'java.lang.Runnable': Unsupported target type.`, even with the interface methods allowlisted. Our proxy mapping is the working path.
2. **No inheritance.** Allowlisting the interface method doesn't reach implementation classes (`invokeMember (greet) on GreeterImpl failed due to: Unknown identifier: greet`). The overriding implementation method must be allowlisted too, and then it works.
   - Non-public implementation classes can't be called at all: allowlisting both the interface method and the private class's method still fails.
   - Real cases: Adventure `TextComponentImpl` and the JDK's `ImmutableCollections$ListN.size()`.
   - TRUSTED policy with `allowAccessInheritance(true)` does reach them (Q2c).
3. **One HostAccess per engine**, under TRUSTED too: `IllegalStateException: Found different host access configuration for a context with a shared engine.` In some orderings this surfaces instead as a misleading `NullPointerException: ... EconomicSet.size() because "set1" is null`.

Working configuration:
```java
Engine engine = Engine.newBuilder("js").sandbox(SandboxPolicy.CONSTRAINED).out(out).err(err).build();
HostAccess.Builder b = HostAccess.newBuilder(HostAccess.CONSTRAINED)
    .allowListAccess(true).allowIterableAccess(true).allowIteratorAccess(true).allowMapAccess(true).allowArrayAccess(true);
for (Member m : generatedAllowlist) b.allowAccess(m);  // API members AND implementation overrides
b.targetTypeMapping(Number.class, Float.class, n -> n instanceof Double || n instanceof Integer || n instanceof Long, Number::floatValue);
for (Class<?> t : interfaces) b.targetTypeMapping(Value.class, t, v -> !v.isHostObject() && (v.canExecute() || v.hasMembers()),
    v -> t.cast(Proxy.newProxyInstance(t.getClassLoader(), new Class<?>[]{t}, new Implementation(t, v))));
b.targetTypeMapping(Value.class, List.class, v -> v.hasArrayElements() && !v.isHostObject(), v -> List.copyOf(copy(v)));
Context c = Context.newBuilder("js").engine(engine).sandbox(SandboxPolicy.CONSTRAINED).out(out).err(err)
    .allowHostAccess(b.build()).allowHostClassLookup(allowedClassNames::contains).build();
```

## Q3. Java collections: CONSTRAINED works with flags; UNTRUSTED is unusable (confirmed)

Tests: `src/Q3.java`, `src/Q3u.java`.

`HostAccess.CONSTRAINED` alone has no list access: `JavaObject[java.util.ImmutableCollections$ListN] is not iterable`, and `.length` is `undefined`. With the list, iterable, iterator and map flags added (accepted):

| Probe | CONSTRAINED + flags | TRUSTED |
|---|---|---|
| `.length`, `[2]`, `for..of`, spread, `Array.from`, `.map` | work | work |
| `for..of` over a non-List Collection or Set; `map.x`, `map.get('x')` | work | work |
| `list.size()`, `collection.size()` | **fail** (`Unknown identifier: size`, non-public JDK classes) | 10 |
| JS array passed where a `List` is expected | fails without a mapping (`Unsupported target type`); **works with a copying `Value -> List` mapping** | works |

**UNTRUSTED:**
- Each of `allowListAccess`, Iterable, Iterator, Map, Array and Buffer is rejected (`...allowListAccess(boolean) set to true, but ... must not be set to true.`).
- `methodScoping(true)` is mandatory.
- With an allowlist, `for..of` over a list gives `is not iterable`, `.length` is undefined, and `sizeOf([1,2])` gives `UnsupportedTypeException`.

## Q4. ECMAScript version: no separate decision needed

Test: `src/Q4.java`.
- `js.ecmascript-version` defaults to `17` (ES2026). The runtime sets no `js.*` options today, so TRUSTED bundles already run at 17.
- CONSTRAINED and ISOLATED use the same default and accept a number or `latest`.
- `staging` is refused at the first eval, not at build: `The js.ecmascript-version option may only be set to "staging" in sandbox policy TRUSTED.`

Results are identical under TRUSTED, CONSTRAINED and ISOLATED:
- **Work:** `toSorted`/`findLast`, `Object.groupBy`, `Promise.withResolvers`, the RegExp `v` flag, Set `union`, Iterator helpers, `Promise.try`, `RegExp.escape`, `Float16Array`, `Error.isError`, `Array.fromAsync`, `Math.sumPrecise`, `Uint8Array.fromBase64`, `Iterator.concat`, `Map.getOrInsert`, and top-level await in a module.
- **Fail:** `using` (SyntaxError, needs `staging`) and `Temporal`. Bun lowers `using` (`__using`/`__dispose` helpers), so our bundles don't need `staging`.

The Effect 4.2.1 bundle gives `Steve:7,14,21,28:70:rejected` under all three policies once a `TextEncoder` exists. Without one, every policy fails with `ReferenceError: TextEncoder is not defined`. The runtime prelude installs it, but the prelude also calls host classes (`SSLContext`, the scheduler, `fetch`/`WebSocket`), so a foreign domain's allowlist must cover those.

## Q5. Engine per foreign domain

Test: `src/Q5.java`, one fresh JVM per row, `-Xmx4g`.
- Time = engine (if new) + context + bundle eval.
- Heap = used heap after GC, delta from start.
- Warm call = host calls a small `Effect.runSync` program.

| Bundle / setup | cold first | each next | heap per domain | warm call |
|---|---|---|---|---|
| 105 KB, TRUSTED shared engine, N=10 | 478 ms | 12 ms | 1.3 MB | 1.45 µs |
| 105 KB, CONSTRAINED engine each, N=10 | 484 ms | 46 ms | 4.7 MB | 1.47 µs |
| 105 KB, ISOLATED engine each, N=10 | 111 ms | 16 ms | RSS +31 MB | 3.0 µs |
| 952 KB, TRUSTED shared, N=10 | 979 ms | 29 ms | 6.6 MB | 1.45 µs |
| 952 KB, CONSTRAINED engine each, N=10 | 990 ms | 205 ms | **34 MB** | 1.48 µs |
| 952 KB, ISOLATED engine each, N=10 | 345 ms | 236 ms | RSS +189 MB | 3.0 µs |

CONSTRAINED on a shared engine matches TRUSTED (12 ms, 1.3 MB). Bundles of one domain that share one allowlist can share that domain's engine.

## Q6. Host call cost (ns per iteration, median of warm rounds)

Test: `src/Q6.java`.

| Benchmark | TRUSTED | CONSTRAINED | ISOLATED |
|---|---|---|---|
| Pure JS loop | 0.3 | 0.3 | 0.1 |
| `api.add(s,1)` (inlined by Graal) | 0.3 | 0.3 | **607** |
| Host String return | 3.5 | 3.5 | **641** |
| `for..of` over a 10-element host List | 101 | 101 | **18,400** |
| Java to JS through our proxy | 11 | 11 | **1,430** |
| Java `Value.execute` | 16 | 16 | **2,500** |

## Q7. Watchdog and limits: works

Test: `src/Q7.java`.
- **`close(true)`** from another thread stops `while(true){}`, a JIT-hot loop or an allocating loop in **0.6-2.9 ms**, with `isCancelled` and `Context execution was cancelled.` ISOLATED takes 1.6-2.4 ms. New contexts on the same engine work afterwards, three times in a row.
- **`interrupt(1s)`** stops the loop in 1-5 ms (`Execution got interrupted.`), and the same context stays usable.
- **`ResourceLimits.statementLimit`** works under CONSTRAINED (10 ms) but is **ignored under ISOLATED**.
- **`sandbox.*` options are accepted under CONSTRAINED with js-community 25.6.5.1:**
  - `MaxCPUTime` 500 ms stops after 507 ms; `MaxStatements` after 12 ms; `MaxStackFrames` after 6 ms; `MaxHeapMemory` 50 MB after 76 ms.
  - `MaxThreads`, `MaxOutputStreamSize` and `MaxCPUTimeCheckInterval` are accepted.
  - `MaxASTDepth` works only as an engine option.
  - Results are the same under ISOLATED.
  - `close()` rethrows the limit exception after a limit is hit.
  - In 25.0.5 these options don't exist: `Could not find option with name sandbox.MaxCPUTime.` (`src/V2505.java`).
- `MaxCPUTime` counts total CPU time for the context's life, so per-tick budgets would need `resetLimits()`. Not measured.

## Q8. ISOLATED: runs, but too slow per crossing

Tests: `src/Q8probe.java`, `src/Q8req.java`, `src/Q8.java`.
- **Artifact:** 60 MB per platform. Without it: `polyglot isolate support is not available on the class path or module path`.
- **Required:** engine `engine.MaxIsolateMemory`, context `sandbox.MaxCPUTime`, and `methodScoping(true)`. UNTRUSTED also requires `MaxHeapMemory`, `MaxASTDepth`, `MaxThreads`, `MaxOutputStreamSize` and `MaxErrorStreamSize`.
- **Works across the isolate:** allowlisted methods and fields, Lists/Collections/Maps, the List copy mapping, the float mapping, and interface proxies (`run`, `listen`, `apply`, 1000 callbacks).
- **Stored callbacks fail:** `IllegalStateException: This scoped object has already been released ... use Value.pin()`. `disableMethodScoping(store)` doesn't help; calling `pin()` inside our mapping fixes it.
- **`Value.toString()` of a JS string** returns `com.oracle.truffle.api.strings.TruffleString`; use `asString()`.
- Startup, memory and call costs are in Q5 and Q6.

## Q9. Paper realism (paper-api 26.3.273)

Test: `src/Q9.java`. The stand-ins are public classes generated by `gen/GenFake.java`, like CraftServer and CraftPlayer; a JDK `Proxy` doesn't work as a stand-in.
- **Few packages:** 556 classes; 5,312 methods, 10,064 fields and 205 constructors, plus 1,115 implementation overrides. Scan 208 ms, HostAccess build 66 ms.
- **All of paper-api + adventure-api/key:** 2,329 classes; 14,176 methods, 23,986 fields and 1,163 constructors. HostAccess build 58 ms.
- **Works:** `Bukkit.getServer().getName()` gives `Paper`, player iteration gives `Steve,Alex`, plus Material, ChatColor, Location and Vector. `Java.type('java.lang.Runtime')` and `getClass()` are refused.
- **Fails:** `getOnlinePlayers().size()`, and **`Component.text('hi').content()`** (TRUSTED gives `hi`).
- `Server.getName` worked only once the implementation's override was allowlisted.

## Recommendation

**(a) CONSTRAINED + generated allowlist + engine per foreign domain: viable**, on two conditions.

What it gives:
- Same host-call speed as TRUSTED.
- About 1 ms watchdog stops.
- Community sandbox limits on 25.6.5.1.
- Per domain it costs about 200 ms and 34 MB for a 950 KB bundle.

Conditions:
1. The generator must also allowlist implementation-class overrides (scan the server jar), because inheritance is forbidden.
2. Non-public classes (Adventure `*Impl`, JDK internals) stay opaque under CONSTRAINED. That needs one of:
   - a generic runtime mechanism (an allowlist-checked call through the public interface), or
   - TRUSTED policy with a CONSTRAINED-like HostAccess plus `allowAccessInheritance(true)`, with IO, native, process and class loading closed by hand.

Upgrade caveat: the sandbox limits require 25.6.5.1, which requires a jvmci-25.6 JDK for JIT.

**(b) ISOLATED for per-tick Paper calls: not affordable.**
- Each crossing costs 0.6-2.5 µs, and iterating a 10-element list costs 18 µs.
- RSS is 31-189 MB per domain.
- Method scoping is forced, so every stored callback needs `pin()`.
- `ResourceLimits` statement limits are ignored.

**(c) ECMAScript version: no separate decision.**
- The sandbox policies use the same default (17, ES2026) as today, and all ES2023-2026 features probed behave identically.
- Only `staging` is TRUSTED-only, and bun lowers `using`.