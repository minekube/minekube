# @minekube/oxlint

Minekube's own Oxlint rules (`minekube/java-type`, `minekube/no-java-packages`), loaded through `jsPlugins` in the root `.oxlintrc.json`, which `mk init` copies into every project and which makes `@minekube/oxlint` a dependency of every project (the template's `package.json`; `sdkPackages` in `apps/cli/installation.ts` packs it).

- `src/index.js` is JavaScript on purpose: Node.js, which runs Oxlint and editors' Oxlint servers, strips no types from files in `node_modules`.
- `test/oxlint.test.ts` runs Oxlint itself on one file per case (Oxlint's RuleTester runs on Node.js only).
