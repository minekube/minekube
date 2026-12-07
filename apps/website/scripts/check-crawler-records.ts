/**
 * The Algolia crawler's record extractor against the built pages (`bun run check:crawler-records` after
 * `bun run build`): it runs algolia-crawler.config.js the way the crawler does, with a stand-in for DocSearch's
 * helper, and checks that each page's records carry the right product and sidebar group, and that headings and
 * content come only from the article. Model selection and record enrichment only; ranking and aggregation are
 * Algolia's.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the crawler config is a script for Algolia's sandbox (a `Crawler` global, no modules); node:vm runs it the same way
import { runInNewContext } from "node:vm";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import type { Element, ElementContent, Root } from "hast";
import { fromHtml } from "hast-util-from-html";
import { select, selectAll } from "hast-util-select";
import { toString } from "hast-util-to-string";
import { Array, Console, Effect, FileSystem, Option, pipe, Predicate, Record, Schema, String } from "effect";
import { CheckFailed, dist, root } from "./Check.ts";
import { productOf } from "../src/directory.ts";

/** What the record extractor is handed: the page's URL, a Cheerio-like `$`, and the DocSearch helper. */
interface ExtractorInput {
  readonly url: URL;
  readonly $: (selector: string) => Selection;
  readonly helpers: { readonly docsearch: (options: DocSearchOptions) => readonly Hit[] };
}
interface Selection {
  readonly find: (child: string) => Selection;
  readonly first: () => { readonly text: () => string };
}
interface DocSearchOptions {
  readonly recordProps: Readonly<Record<string, unknown>>;
  readonly indexHeadings: boolean;
}
interface Hit {
  readonly hierarchy: { readonly lvl0: unknown; readonly lvl1: string };
  readonly type: string;
  readonly text?: string;
}

const Extractor = Schema.declare((u: unknown): u is (input: ExtractorInput) => unknown => Predicate.isFunction(u));
const CrawlerConfig = Schema.Struct({
  startUrls: Schema.NonEmptyArray(Schema.String),
  exclusionPatterns: Schema.Array(Schema.String),
  actions: Schema.NonEmptyArray(Schema.Struct({ indexName: Schema.String, recordExtractor: Extractor })),
  initialIndexSettings: Schema.Record(Schema.String, Schema.Struct({ attributesForFaceting: Schema.Array(Schema.String) })),
});
const CrawlerRecords = Schema.Array(Schema.Struct({
  product: Schema.String,
  type: Schema.String,
  hierarchy: Schema.Struct({ lvl0: Schema.String, lvl1: Schema.String }),
}));
const RecordProp = Schema.Struct({ defaultValue: Schema.String });

const knownGroups: ReadonlyMap<string, string> = new Map([
  ["/games/", "Games"],
  ["/games/quick-start", "Games / Get started"],
  ["/cloud/servers/paper-quickstart", "Cloud / Servers"],
  ["/networks/concepts/network", "Networks / Concepts"],
  ["/connect/quick-start", "Get started"],
  ["/blog/", "Blog"],
  ["/changelog/", "Changelog"],
]);

const headingTags: readonly (readonly [string, string])[] = [
  ["lvl2", "h2"],
  ["lvl3", "h3"],
  ["lvl4", "h4"],
  ["lvl5", "h5"],
  ["lvl6", "h6"],
  ["content", "p,li"],
];

const text = (node: Element | Root | undefined) => (node === undefined ? "" : toString(node));
const sameNodes = (a: readonly Element[], b: readonly Element[]) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && Array.every(Array.fromIterable(left), (node) => right.has(node));
};

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(`${root}/algolia-crawler.config.js`);
  // `new Crawler(options)` evaluates to the options: a constructor that returns an object gives that object
  const Crawler = function (options: unknown) {
    return options;
  };
  const config = yield* Schema.decodeUnknownEffect(CrawlerConfig)(runInNewContext(source, { Crawler }));
  const [action] = config.actions;
  const facets = Option.getOrUndefined(Record.get(config.initialIndexSettings, action.indexName))?.attributesForFaceting ?? [];
  if (!Array.contains(facets, "filterOnly(product)")) return yield* CheckFailed.make({ message: `${action.indexName}: product is no facet` });

  const problems: string[] = [];
  const expect = (condition: boolean, message: string) => {
    if (!condition) problems.push(message);
  };
  const typesByPath = new Map<string, ReadonlySet<string>>();
  let games = 0;
  const files = yield* fs.readDirectory(dist, { recursive: true });
  const pages = Array.filter(files, (file) => String.endsWith(".html")(file));
  for (const file of pages) {
    const path = "/" + pipe(file, String.replaceAll("\\", "/"), String.replace(/(^|\/)index\.html$/, "$1"), String.replace(/\.html$/, ""));
    const url = new URL(path, config.startUrls[0]);
    if (Array.some(config.exclusionPatterns, (pattern) => new Bun.Glob(pattern).match(url.href))) continue;
    const html = yield* fs.readFileString(`${dist}/${file}`);
    const tree = fromHtml(html);
    const main = select("main", tree);
    if (main === undefined) return yield* CheckFailed.make({ message: `${path}: missing main` });
    // An overview card outside the article must never become a heading or content hit.
    const card = fromHtml("<aside><h2>Overview card</h2><p>Card summary</p></aside>", { fragment: true });
    main.children.push(...Array.filter(card.children, (node): node is ElementContent => node.type !== "doctype"));
    // the product of the directory whose URL the page is under; pages of no product count as Connect's, whose
    // records carry only their sidebar group
    const product = Option.getOrUndefined(productOf(path));
    const expectedProduct = product?.id ?? "connect";
    const productName = product === undefined || product.id === "connect" ? "" : product.name;
    const title = select("main h1", tree);
    const group = select('details:has(a[aria-current="page"]) summary span', tree);
    const label = group === undefined ? "" : String.trim(toString(group));
    const section = String.startsWith("/blog")(path) ? "Blog" : String.startsWith("/changelog")(path) ? "Changelog" : "Documentation";
    const expectedGroup = productName !== ""
      ? Array.join(Array.filter([productName, label], (part) => part !== ""), " / ")
      : label !== "" ? label : section;

    // Cheerio's $(selector).find(child)...first().text(), as the record extractor uses it.
    const selection = (selector: string): Selection => ({
      find: (child) => selection(`${selector} ${child}`),
      first: () => ({ text: () => text(select(selector, tree)) }),
    });
    const prop = (recordProps: Readonly<Record<string, unknown>>, key: string) => {
      const value = Option.getOrUndefined(Record.get(recordProps, key));
      return typeof value === "string" ? value : "";
    };
    const docsearch = ({ recordProps, indexHeadings }: DocSearchOptions): readonly Hit[] => {
      expect(indexHeadings, `${path}: headings are not indexed`);
      // An XPath lang selector fails every page in the crawler; helpers.docsearch sets lang itself (#197).
      expect(!Record.has(recordProps, "lang"), `${path}: unexpected lang selector`);
      const heading = select(prop(recordProps, "lvl1"), tree);
      expect(heading === title, `${path}: lvl1 is not the page title`);
      const lvl0 = Schema.decodeUnknownOption(RecordProp)(Option.getOrUndefined(Record.get(recordProps, "lvl0")));
      const hierarchy = { lvl0: Option.getOrUndefined(Option.map(lvl0, (p) => p.defaultValue)), lvl1: String.trim(text(heading)) };
      const hits: Hit[] = heading === undefined ? [] : [{ hierarchy, type: "lvl1" }];
      for (const [type, tag] of headingTags) {
        const found = selectAll(prop(recordProps, type), tree);
        const expected = Array.flatMap(selectAll(".sl-markdown-content", tree), (article) => selectAll(tag, article));
        expect(sameNodes(found, expected), `${path}: ${type}`);
        hits.push(...Array.map(found, (node) => ({ hierarchy, type, text: toString(node) })));
      }
      return hits;
    };

    const records = yield* Schema.decodeUnknownEffect(CrawlerRecords)(action.recordExtractor({ url, $: selection, helpers: { docsearch } }));
    if (expectedProduct === "games") {
      games++;
      expect(records.length > 0 && String.trim(text(title)) !== "", `${path}: missing Games title or records`);
    }
    for (const record of records) {
      expect(record.product === expectedProduct, `${path}: product ${record.product}, expected ${expectedProduct}`);
      const lvl0 = knownGroups.get(path) ?? expectedGroup;
      expect(record.hierarchy.lvl0 === lvl0, `${path}: lvl0 ${record.hierarchy.lvl0}, expected ${lvl0}`);
      if (path === "/connect/quick-start") expect(record.hierarchy.lvl1 === "Quick start", `${path}: lvl1 ${record.hierarchy.lvl1}`);
      if (expectedProduct === "games") expect(record.hierarchy.lvl1 !== "", `${path}: empty lvl1`);
    }
    if (records.length > 0) typesByPath.set(path, new Set(Array.map(records, (record) => record.type)));
  }
  for (const path of knownGroups.keys()) {
    const types = typesByPath.get(path);
    expect(types?.has("lvl2") === true, `${path}: missing lvl2 record`);
    expect(types?.has("content") === true, `${path}: missing content record`);
  }
  if (problems.length > 0) return yield* CheckFailed.make({ message: Array.join(problems, "\n") });
  yield* Console.log(`Checked ${games} Games pages; ${typesByPath.size} pages produced crawler records.`);
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
