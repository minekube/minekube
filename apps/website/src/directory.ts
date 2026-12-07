// The docs directory, like Cloudflare's src/content/directory: one YAML file per product in src/content/directory,
// naming the product, its URL (the first segment of every page it has: its landing page, or its docs overview when it
// has no landing), where its docs start when it has a landing, its group and any further groups it sits in. The header's
// product menu and /products/ link a product's URL, so every product opens on its front page. Groups are the
// product menu and /products/, never a URL level. astro.config.ts makes one sidebar topic per product from it, and the
// header, /products/ and llms.txt read it, so a product is added in one place.
// Only products with real content go in. Astro loads its config synchronously, so the files are read that way.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Astro loads its config synchronously, and Bun has no synchronous file read of its own
import {readFileSync} from 'node:fs'
import {Array, Effect, Option, Order, Schema, String} from 'effect'

/** The groups, in menu order, each with the product it leads with. Universe comes once it has content. */
export const groups = [
  {name: 'Connect', lead: 'connect'},
  {name: 'Identity', lead: 'identity'},
  {name: 'Games', lead: 'games'},
  {name: 'Cloud', lead: 'cloud'},
  {name: 'Platform', lead: 'fundamentals'},
] as const

const Group = Schema.Literals(Array.map(groups, (g) => g.name))
export type Group = typeof Group.Type

const Entry = Schema.Struct({
  name: Schema.String,
  /** An icon of src/icons.ts. */
  icon: Schema.String,
  entry: Schema.Struct({
    /** Where it starts: `/<segment>/`, the first segment of all of its pages; its landing page, or its docs overview. */
    url: Schema.String.check(Schema.isPattern(/^\/[a-z-]+\/$/)),
    /** Where its docs start, when `url` is a landing page of its own: a page under `url`, such as `/games/overview`. */
    docs: Schema.optional(Schema.String.check(Schema.isPattern(/^\/[a-z-]+\/[a-z-]+$/))),
    group: Group,
    additional_groups: Schema.optional(Schema.Array(Group)),
    /** A product that is not in production yet. */
    status: Schema.optional(Schema.Literals(['Preview'])),
  }),
  meta: Schema.Struct({description: Schema.String}),
})

/** A product, with its id: the file's name, `networks` for `networks.yaml`. */
export type Product = typeof Entry.Type & {readonly id: string}

const folder = 'src/content/directory'

/** Every product of the directory, by file name. */
export const products: ReadonlyArray<Product> = Effect.runSync(
  Effect.forEach(
    Array.sort(Array.fromIterable(new Bun.Glob('*.yaml').scanSync({cwd: folder})), Order.String),
    (file) => Effect.map(
      Schema.decodeUnknownEffect(Entry)(Bun.YAML.parse(readFileSync(`${folder}/${file}`, 'utf8'))),
      (entry): Product => ({...entry, id: String.replace(/\.yaml$/, '')(file)}),
    ),
    {concurrency: 1},
  ),
)

/** Whether `product` sits in `group`, as its own group or a further one. */
const inGroup = (product: Product, group: Group) =>
  product.entry.group === group || Array.contains(product.entry.additional_groups ?? [], group)

/** A group's products: its lead first, then its own products by name, then those whose main group is another. */
export const productsOf = (group: (typeof groups)[number]): ReadonlyArray<Product> => {
  const order = Order.mapInput(Order.Tuple([Order.Number, Order.String]), (p: Product) =>
    [p.id === group.lead ? 0 : p.entry.group === group.name ? 1 : 2, p.name] as const)
  return Array.sort(Array.filter(products, (p) => inGroup(p, group.name)), order)
}

/** Every product once, in menu order: by its own group, then as its group lists it. */
export const inOrder: ReadonlyArray<Product> = Array.flatMap(groups, (group) => Array.filter(productsOf(group), (p) => p.entry.group === group.name))

/** The product a path belongs to, by the first segment of its URL. */
export const productOf = (path: string): Option.Option<Product> =>
  Array.findFirst(products, (p) => path === String.slice(0, -1)(p.entry.url) || String.startsWith(p.entry.url)(path))

/** The directory as Markdown: a heading per group and a link per product, for the Markdown twin of /products/. */
export const directoryMarkdown = (site: string) =>
  Array.join(Array.map(groups, (group) =>
    `## ${group.name}\n\n` + Array.join(Array.map(productsOf(group), (p) =>
      `- [${p.name}](${site}${p.entry.url})${p.entry.status !== undefined ? ` (${p.entry.status})` : ''}: ${p.meta.description}`), '\n')), '\n\n')
