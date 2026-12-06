import { Schema } from "effect";
import { Html } from "effect/ui/html";

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Effect UI component, `(h, options) => Child`, whose signature effect/ui defines.
export const Home = Html.component({
  name: "Home",
  model: Schema.Void,
  message: Schema.Never,
}).make({
  init: () => undefined,
  update: {},
  view: (h) => h.main(h.h1("Minekube")),
});
