/**
 * The one Command of the full-screen view: what it asks `mk dev` to do (`Act`), run by the session's controls, whose
 * results come back as messages. The view only issues it; `run.ts` provides how, and a test fakes it.
 */
import { Command } from "effect/ui";
import { Act, Message } from "./model.ts";

export class Acts extends Command.Service<Acts>()("mk/dev/Acts", { args: { act: Act }, success: Message, stream: true }) {}
