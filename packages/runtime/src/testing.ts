import { Schema, String } from "effect";
import { MessageLog } from "effect/ui";

const Frames = Schema.Array(Schema.fromJsonString(MessageLog.Wire));

/**
 * Decodes a recording (one Wire frame per line, as `Recording` writes it on a server or client) and
 * checks every frame against the Wire Schema. Pass the frames to `Story.fromLog` to replay it.
 */
export const decodeRecording = (text: string) => Schema.decodeEffect(Frames)(String.split(String.trim(text), "\n"));
