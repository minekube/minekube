import { Instances, sleepWhenEmpty } from "@minekube/paper";
import { Effect } from "effect";

// When the game's server sleeps: once no player has been on it for 10 minutes it stops itself, and the next player's
// login wakes it again. Only a managed server sleeps (`Minekube.Instance` in alchemy.run.ts); a server you run yourself
// (`mk server`) never does. It is yours to change: another time, or `Sleep.whenEmpty` with your own count of players.
export const sleep = sleepWhenEmpty("10 minutes").pipe(Effect.provide(Instances.layerSelf));
