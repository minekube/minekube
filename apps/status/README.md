# Status

**Ownership:** Private product code. [Minekube Status](https://github.com/minekube/status) already runs on a Cloudflare Worker.

**Target:** Keep the public page, HTTP checks, and aggregation on Workers. Use the existing Worker as the migration starting point. Keep raw Bedrock and authenticated gameplay probes in a runtime that can exercise the actual client transport; publish their results to the Worker. Reuse [Craftless](https://github.com/minekube/craftless) where it fits.

**First slice:** Carry over the existing evidence rules: a successful unauthenticated Java probe does not establish that authenticated joins work, and missing or stale evidence does not make a component healthy.
