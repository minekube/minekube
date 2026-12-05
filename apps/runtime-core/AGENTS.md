# Runtime core

Shared by the Paper runtime, the Velocity runtime and the Fabric client runtime, compiled into each as a source directory. Bundle hosting only: watch a directory, load and swap bundles in their own GraalJS contexts, own registrations, time and report JS calls. Nothing here knows a platform; each runtime adds its `Host` subclass and `Platform`. Java 21, no dependencies beyond GraalVM polyglot.
