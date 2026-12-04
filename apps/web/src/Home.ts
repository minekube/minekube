import { Schema } from "effect";
import { Html } from "effect/ui/html";

export const Home = Html.component({
  name: "Home",
  model: Schema.Void,
  message: Schema.Never,
}).make({
  init: () => undefined,
  update: {},
  view: (h) => h.main(h.h1("Minekube"), h.a.attr("href", "/?view=replay").children("Open a match recording")),
});
