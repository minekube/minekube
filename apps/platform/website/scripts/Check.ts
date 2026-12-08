import { Schema } from "effect";

/** A check of the site found something wrong; the message says what. */
export class CheckFailed extends Schema.TaggedError<CheckFailed, { readonly brand: unique symbol }>()("CheckFailed", { message: Schema.String }) {}

/** The site's root folder, `apps/platform/website`. */
export const root = `${import.meta.dir}/..`;

/** The built site. */
export const dist = `${root}/dist`;
