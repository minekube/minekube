/**
 * Links to directories that work for everyone: on Windows a junction, which anyone may make, where a symbolic link
 * needs administrator rights or Developer Mode; elsewhere the type means nothing and it is a symbolic link.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink takes no link type, and Windows needs a junction.
import { symlink } from "node:fs/promises";
import { Effect, Schema, String } from "effect";

export class LinkFailed extends Schema.TaggedError<LinkFailed, { readonly brand: unique symbol }>()("LinkFailed", { link: Schema.String, target: Schema.String, reason: Schema.String }) {
  override get message() {
    return `Could not link ${this.link} to ${this.target}: ${this.reason}`;
  }
}

/** Links `link` to the directory `target`, which must be an absolute path. */
export const linkDirectory = ({ target, link }: { readonly target: string; readonly link: string }) =>
  Effect.tryPromise({ try: () => symlink(target, link, "junction"), catch: (cause) => LinkFailed.make({ link, target, reason: cause instanceof Error ? cause.message : "it failed" }) });

/** A path as Windows may read a junction's target back (`\\?\C:\x\`), and with either separator, made comparable. */
const comparable = (file: string) =>
  process.platform === "win32" ? String.toLowerCase(String.replace(/\\+$/, "")(String.replace(/^\\\\\?\\/, "")(String.replaceAll("/", "\\")(file)))) : file;

/** Whether `read`, a link's target as `readLink` gives it, is `target`. */
export const pointsAt = ({ read, target }: { readonly read: string; readonly target: string }) => comparable(read) === comparable(target);
