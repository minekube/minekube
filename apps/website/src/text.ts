// Text helpers the site's Markdown and feed code shares.
import {Array, Function, String} from 'effect'

type Replacer = (match: string, ...groups: string[]) => string

/**
 * Replaces each match of `pattern` with what `replacer` makes of it and its groups, like `String.prototype.replace`
 * with a function, which effect/String.replace does not take. A group that did not take part is `undefined`.
 */
export const replaceWith: {
  (pattern: RegExp, replacer: Replacer): (self: string) => string
  (self: string, pattern: RegExp, replacer: Replacer): string
} = Function.dual(3, (self: string, pattern: RegExp, replacer: Replacer): string =>
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- effect/String.replace takes no replacer function
  self.replace(pattern, replacer))

/** Every match of a global `pattern` in `self`. */
export const matches = (pattern: RegExp) => (self: string): RegExpMatchArray[] => Array.fromIterable(String.matchAll(pattern)(self))
