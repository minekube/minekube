# Web

**Ownership:** Private monorepo. The Effect UI starter is already here. [Minekube Website](https://github.com/minekube/website) is the existing dashboard and the migration reference.

**Target:** TypeScript, Bun, Effect, and `effect/ui`, built with Vite and deployed by Alchemy. Serve public pages and hashed assets from Cloudflare Static Assets. Add server rendering where it makes a concrete difference. The dashboard owns the UI for accounts, organizations, endpoints, domains, and billing; write operations go through the Connect API.

**First slice:** Move one endpoint screen over with its authentication, permissions, and server-side behavior intact.
