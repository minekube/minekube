import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import type { LocalDecision, LocalEvent } from "./generated-contract";

// These decisions return to Paper before the event finishes.
const decide = (event: LocalEvent): LocalDecision => Match.value(event).pipe(
  Match.discriminatorsExhaustive("_tag")({
    "inventory.click": ({ menu, boundItem, boundCursor }) => ({
      cancel: menu || boundItem || boundCursor,
      closeMenu: false,
    }),
    "inventory.drag": ({ menu, boundCursor }) => ({ cancel: menu || boundCursor, closeMenu: false }),
    "inventory.drop": ({ boundItem }) => ({ cancel: boundItem, closeMenu: false }),
    "inventory.use": ({ boundItem }) => ({ cancel: boundItem, closeMenu: false }),
  }),
);

Object.assign(globalThis, {
  // The host produces the generated LocalEvent shape and validates the returned decision.
  minekubeHandleLocalEvent: (json: string) => Effect.runSync(
    Effect.sync(() => JSON.stringify(decide(JSON.parse(json) as LocalEvent))),
  ),
});
