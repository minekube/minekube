# Runtime core

Shared by the Paper runtime, the Velocity runtime and the Fabric client runtime, compiled into each as a source directory. Bundle hosting only: watch a directory, load and swap bundles in their own GraalJS contexts, own registrations, time and report JS calls. Nothing here knows a platform; each runtime adds its `Host` subclass and `Platform`. Java 21, no dependencies beyond GraalVM polyglot.

- JS runs on one thread per platform, the bundle thread (`Platform.isBundleThread` / `runOnBundleThread`). `Callbacks` keeps every JS function or object that Java receives as an interface on it: a call there runs right away, a call from another thread without a result is queued and returns at once, a call with a result runs there and waits up to a second (`Host.call`). The interfaces come from `src/main/resources/minekube/interfaces.txt` of each runtime, written by `generateTypes` next to the types; never edit it.
- A host method that takes a `Value` handler dispatches itself with `Host.queue`, `Host.call` or `Host.later`. Never call into a `Value` off the bundle thread, not even `canExecute()`: entering the context from a second thread fails.
- Not covered: classes a bundle makes with `Java.extend` call JS on whatever thread calls them.
