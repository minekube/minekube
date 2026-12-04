import type { GameHandlers } from "./game";
import type { Recording } from "./replay";
import { sign } from "./sign";
import { survival } from "./survival";

export const demoGames = { sign, survival } satisfies Record<Recording["game"], GameHandlers>;
export type DemoGameId = keyof typeof demoGames;
