/**
 * Link integrity of the built site (`bun run check:links` after `bun run build`). Every link, image, srcset entry and
 * URL-valued meta tag in every page, every old VitePress path, every Worker redirect and every sitemap entry is routed
 * through the Worker (worker/Website.ts) the way production routes it, and must land on a file, and on the anchor it
 * names. No draft page is published, listed in a sitemap or linked from llms.txt.
 */
import { parseFrontmatter } from "@astrojs/markdown-remark";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, FileSystem, Option, Path, pipe, Record, Schema, String } from "effect";
import { XMLParser } from "fast-xml-parser";
import { slug as githubSlug } from "github-slugger";
import { parse } from "parse5";
import * as Website from "../worker/Website.ts";
import { CheckFailed, dist, root } from "./Check.ts";
import { matches } from "../src/text.ts";

const origin = "https://minekube.com";
// A staging build links its own pages on staging.minekube.com (src/plugins/llms.ts).
const internal = (url: URL) => url.origin === origin || url.origin === "http://minekube.com" || url.origin === "https://staging.minekube.com";

/** The parts of a parse5 node this check reads. */
interface HtmlNode {
  readonly nodeName: string;
  readonly tagName?: string | undefined;
  readonly attrs?: readonly { readonly name: string; readonly value: string }[] | undefined;
  readonly childNodes?: readonly HtmlNode[] | undefined;
}

interface Page {
  readonly ids: ReadonlySet<string>;
  readonly links: ReadonlySet<string>;
  readonly base: URL;
}

/** A link's target that does not resolve; the message says why. */
class Broken extends Schema.TaggedError<Broken, { readonly brand: unique symbol }>()("Broken", { reason: Schema.String }) {}

const Sitemap = Schema.Struct({ loc: Schema.String });
const SitemapIndex = Schema.Struct({ sitemapindex: Schema.optional(Schema.Struct({ sitemap: Schema.optional(Schema.Array(Sitemap)) })) });
const UrlSet = Schema.Struct({ urlset: Schema.optional(Schema.Struct({ url: Schema.optional(Schema.Array(Sitemap)) })) });
const xml = new XMLParser({ isArray: (name) => name === "url" || name === "sitemap" });

/** The URLs in a srcset. A URL token may contain commas (notably data: URLs); descriptors end at the next comma. */
const srcsetUrls = (srcset: string) => {
  const urls: string[] = [];
  let candidates = String.trim(srcset);
  while (candidates !== "") {
    const url = Option.getOrElse(Option.map(String.match(/^\S+/)(candidates), (m) => m[0]), () => candidates);
    urls.push(String.replace(/,+$/, "")(url));
    candidates = String.slice(url.length)(candidates);
    if (!String.endsWith(",")(url)) candidates = String.replace(/^[^,]*/, "")(candidates);
    candidates = String.replace(/^[,\s]+/, "")(candidates);
  }
  return urls;
};

const urlMeta = /^(?:og:(?:url|(?:image|audio|video)(?::(?:secure_)?url)?)|twitter:(?:image(?::src)?|player(?::stream)?))$/i;

/** The ids and links of a parsed page. */
const scanPage = (document: HtmlNode, base: URL): Page => {
  const ids = new Set<string>();
  const links = new Set<string>();
  const visit = (node: HtmlNode) => {
    const attrs = Record.fromEntries(Array.map(node.attrs ?? [], ({ name, value }) => [name, value] as const));
    const attr = (name: string) => Option.getOrUndefined(Record.get(attrs, name));
    const id = attr("id");
    if (id !== undefined && id !== "") ids.add(id);
    for (const value of [attr("href"), attr("src")]) if (value !== undefined) links.add(value);
    const srcset = attr("srcset");
    if (srcset !== undefined && srcset !== "") for (const url of srcsetUrls(srcset)) links.add(url);
    const content = attr("content");
    if (node.tagName === "meta" && content !== undefined && content !== "") {
      const key = attr("property") ?? attr("name") ?? "";
      if (/^(?:https?:\/\/|\/)/i.test(content) || urlMeta.test(key)) links.add(content);
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(document);
  return { ids, links, base };
};

/** A page's id as Starlight names it: `/connect/connectors/` and `/connect/connectors/index.html` and `/connect/connectors.md` are all `/connect/connectors`. */
const pageId = (path: string) => pipe(path, String.replace(/\/index\.html$/, "/"), String.replace(/\.(md|html)$/, ""), String.replace(/\/$/, ""));

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = path.join(root, "src/content");
  const errors = new Set<string>();
  const fail = (source: string, target: string, reason: string) => errors.add(`${source} -> ${target}: ${reason}`);

  // The files the deploy uploads as static assets: all of dist/ but the special files Cloudflare reads as config.
  const files = yield* fs.readDirectory(dist, { recursive: true });
  const assetFiles = yield* Effect.filter(files, (file) => Effect.map(fs.stat(path.join(dist, file)), (info) => info.type === "File"), { concurrency: "unbounded" });
  const assets: ReadonlySet<string> = new Set(
    Array.map(Array.filter(assetFiles, (file) => !Array.contains([".assetsignore", "_headers", "_redirects"], file)), (file) => `/${String.replaceAll("\\", "/")(file)}`),
  );

  // Static Assets serve files with auto-trailing-slash HTML handling, without _redirects.
  const fileResponse = (file: string) => new Response(null, { headers: { "x-asset-path": encodeURI(file) } });
  const redirect = (location: string) => new Response(null, { status: 308, headers: { location } });
  const serveAsset = (request: Request) => {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    if (assets.has(pathname)) return fileResponse(pathname);
    const clean = String.replace(/\/$/, "")(pathname);
    if (String.endsWith("/")(pathname) && assets.has(`${clean}/index.html`)) return fileResponse(`${clean}/index.html`);
    if (String.endsWith("/index")(clean) && assets.has(`${clean}.html`)) return redirect(String.slice(0, -5)(clean));
    if (assets.has(`${clean}.html`)) return pathname === clean ? fileResponse(`${clean}.html`) : redirect(clean);
    if (assets.has(`${clean}/index.html`)) return redirect(`${clean}/`);
    return new Response(null, { status: 404 });
  };
  // The Worker runs before Static Assets for every request (infra/src/Website.ts: runWorkerFirst), so it routes every link.
  const origins = Website.Origins.of({
    assets: (request) => Effect.sync(() => serveAsset(request)),
    watch: (request) => Effect.fail(Website.OriginError.make({ origin: "watch", cause: `check-links does not reach ${request.url}` })),
    // Without the old site: a link to a page this site lacks is broken, even where prod sends it to connect.minekube.com.
    legacy: Option.none(),
  });
  const route = (url: URL) => Effect.provideService(Website.respond(new Request(url, { method: "HEAD" })), Website.Origins, origins);

  const pages = new Map<string, Page>();
  for (const file of assets) {
    if (!String.endsWith(".html")(file)) continue;
    const html = yield* fs.readFileString(path.join(dist, file));
    const base = new URL(pipe(file, String.replace(/\/index\.html$/, "/"), String.replace(/\.html$/, "")), origin);
    pages.set(file, scanPage(parse(html), base));
  }

  /** Follows `target` through the Worker's redirects to the file it serves; records a failure and gives none if it breaks. */
  const checkLink = (source: string, target: string, base: string | URL, requirePage = false) =>
    Effect.gen(function* () {
      let url = yield* Effect.fromOption(Option.fromNullOr(URL.parse(target, base))).pipe(Effect.mapError(() => Broken.make({ reason: "Invalid URL" })));
      const seen = new Set<string>();
      while (internal(url)) {
        const at = url.pathname + url.search;
        if (seen.has(at)) return yield* Broken.make({ reason: `redirect loop at ${at}` });
        if (seen.size >= 10) return yield* Broken.make({ reason: `too many redirects at ${at}` });
        seen.add(at);
        const response = yield* route(url).pipe(Effect.mapError((error) => Broken.make({ reason: `${error.origin}: ${globalThis.String(error.cause)}` })));
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location !== null && location !== "") {
          const next = new URL(location, url);
          if (!String.includes("#")(location)) next.hash = url.hash;
          url = next;
          continue;
        }
        const file = decodeURI(response.headers.get("x-asset-path") ?? "");
        const page = pages.get(file);
        if (!response.ok || (requirePage && page === undefined)) return yield* Broken.make({ reason: `missing ${at}` });
        if (url.hash !== "" && page !== undefined && !page.ids.has(decodeURIComponent(String.slice(1)(url.hash)))) {
          return yield* Broken.make({ reason: `missing anchor in ${file}` });
        }
        return Option.some(file);
      }
      return Option.none<string>();
    }).pipe(Effect.catchTag("Broken", (broken) => Effect.sync(() => {
      fail(source, target, broken.reason);
      return Option.none<string>();
    })));

  for (const [file, { links, base }] of pages) {
    for (const target of links) yield* checkLink(file, target, base);
  }
  const vitepressPaths = yield* fs.readFileString(path.join(root, "scripts/fixtures/vitepress-paths.txt"));
  for (const old of String.split(vitepressPaths, /\r?\n/)) {
    if (old !== "" && !String.startsWith("#")(old)) yield* checkLink("vitepress-paths.txt", old, origin, true);
  }
  // every redirect of the Worker lands on a page that exists
  for (const from of Website.redirects.keys()) yield* checkLink("worker/Website.ts redirects", from, origin);

  // Draft pages, by the page id Starlight would publish them at.
  const drafts = new Map<string, string>();
  const markdown = /\.mdx?$/;
  for (const rel of yield* fs.readDirectory(content, { recursive: true })) {
    if (!markdown.test(rel)) continue;
    const file = path.join(content, rel);
    if ((yield* fs.stat(file)).type !== "File") continue;
    const source = yield* fs.readFileString(file);
    const { frontmatter } = parseFrontmatter(source);
    if (frontmatter["draft"] !== true) continue;
    const declared = frontmatter["slug"];
    const slug = typeof declared === "string"
      ? declared
      : pipe(
          rel,
          String.replaceAll("\\", "/"),
          String.replace(/^[^/]+\//, ""),
          String.replace(markdown, ""),
          String.split("/"),
          Array.map((segment) => githubSlug(segment)),
          Array.join("/"),
          String.replace(/(^|\/)index$/, ""),
        );
    drafts.set(pageId("/" + String.replace(/^\/+/, "")(slug)), `src/content/${rel}`);
  }
  const checkDraft = (source: string, at: string) => {
    const draft = drafts.get(pageId(at));
    if (draft !== undefined) fail(source, at, `publishes draft ${draft}`);
  };
  for (const file of assets) if (/\.(html|md)$/.test(file)) checkDraft("dist", file);

  // Every sitemap entry is a local page that resolves and is no draft.
  const locations = Effect.fn(function* <E>(file: string, entries: readonly { readonly loc: string }[] | undefined, visit: (found: string, at: string) => Effect.Effect<void, E>) {
    if (entries === undefined || entries.length === 0) return yield* CheckFailed.make({ message: `${file}: empty or missing sitemap entries` });
    for (const { loc } of entries) {
      const url = URL.parse(loc);
      const found = url !== null && internal(url) ? yield* checkLink(file, loc, origin) : Option.none<string>();
      if (url !== null && Option.isSome(found)) yield* visit(found.value, decodeURIComponent(url.pathname));
      else fail(file, loc, "missing local sitemap target");
    }
  });
  const readXml = Effect.fn(function* <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, file: string) {
    const text = yield* fs.readFileString(path.join(dist, file));
    return yield* Schema.decodeUnknownEffect(schema)(xml.parse(text));
  });
  const index = "/sitemap-index.xml";
  const { sitemapindex } = yield* readXml(SitemapIndex, index);
  yield* locations(index, sitemapindex?.sitemap, (file) =>
    Effect.flatMap(readXml(UrlSet, file), ({ urlset }) => locations(file, urlset?.url, (_, at) => Effect.sync(() => checkDraft(file, at)))));

  for (const file of ["/llms.txt", "/llms-full.txt"]) {
    const text = yield* fs.readFileString(path.join(dist, file));
    for (const [target] of matches(/(?:https?:\/\/|(?<=\]\()\/)[^\s)<>`]*[^\s).,<>`]/g)(text)) {
      const url = URL.parse(target, origin);
      if (url !== null && internal(url)) checkDraft(file, decodeURIComponent(url.pathname));
    }
  }

  if (errors.size > 0) return yield* CheckFailed.make({ message: Array.join(Array.fromIterable(errors), "\n") });
  yield* Console.log(`Link integrity passed for ${pages.size} HTML pages.`);
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
