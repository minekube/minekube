import { Schema } from "effect";
import { MessageLog } from "effect/ui";

const Frames = Schema.Array(Schema.fromJsonString(MessageLog.Wire));

/**
 * Decodes a game recording (one Wire frame per line, as `Recording` writes it on the server) and
 * checks every frame against the Wire Schema. Pass the frames to `Story.fromLog` to replay it.
 */
export const decodeRecording = (text: string) => Schema.decodeUnknownEffect(Frames)(text.trim().split("\n"));
