import { Html } from "@effect/ui/html";
import { Schema } from "effect";

export const Home = Html.component({
  name: "Home",
  model: Schema.Void,
  message: Schema.Never,
}).make({
  init: () => undefined,
  update: {},
  view: (h) => h.main(h.h1("Minekube")),
});
