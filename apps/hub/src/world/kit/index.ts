// Headless world behaviours: logic only, no blocks chosen. Each takes the consumer's builders for its parts and returns
// them with the behaviour attached; the state is the consumer's. Styles (`../styles/`) draw the parts.
export { Area, Platform, Portal } from "./Area.ts";
export * as Board from "./Board.ts";
export { Door } from "./Door.ts";
export { Pressable } from "./Pressable.ts";
