import { Array, Context, Effect, Option, Record, Schema, String } from "effect";
import { docsRedirects } from "../src/redirects";

/**
 * What minekube.com answers before its files: every request reaches the Worker first (`runWorkerFirst: true` in
 * `infra/src/Website.ts`), so it owns every redirect of the site (there is no `public/_redirects`), redirects the old
 * host connect.minekube.com, makes `.html` URLs canonical, gives the `.md` routes their content type and serves the
 * branded 404. The headers are the ones Cloudflare Pages served, which the site was first deployed on.
 */

/** A redirect the Worker answers itself. */
export interface Redirect {
  readonly status: 301 | 302;
  readonly destination: string;
}

const moved = (destination: string): Redirect => ({ status: 301, destination });
const discord: Redirect = { status: 302, destination: "https://discord.com/invite/6vMDqWE" };

/** A page that moved: its old path in every form the site served it (clean, slash, .html, index.html, .md) goes to its new one. */
const movedPage = (from: string, to: string) => [
  ...Array.map(["", "/", ".html", "/index.html"], (suffix) => [`${from}${suffix}`, moved(to)] as const),
  [`${from}.md`, moved(`${String.replace(/\/$/, "")(to)}.md`)] as const,
];

/** Every redirect of the site, by path. A removed or renamed page gets a 301 here. */
export const redirects: ReadonlyMap<string, Redirect> = new Map<string, Redirect>([
  ["/discord", discord],
  ["/discord/", discord],
  ...Array.map(["/guide/games", "/guide/games/", "/guide/games.html", "/guide/games/index.html"], (path) => [path, moved("/games/")] as const),
  ["/guide/games.md", moved("/games.md")],
  // Docs pages that moved (src/redirects.ts).
  ...Array.flatMap(Record.toEntries(docsRedirects), ([from, to]) => movedPage(from, to)),
  // Published URLs the build no longer emits.
  ["/.well-known/llms.txt", moved("/llms.txt")],
  ["/.well-known/llms-full.txt", moved("/llms-full.txt")],
  ["/sitemap.xml", moved("/sitemap-index.xml")],
  ["/plans.md", moved("/plans")],
  // the downloads page is its buttons and has no Markdown of its own
  ["/guide/downloads.md", moved("/connect/downloads")],
  ["/credits", moved("/blog/minekube-and-akua")],
  ["/credits.md", moved("/blog/minekube-and-akua")],
  ["/guide/changelog", moved("/changelog/")],
  ["/guide/changelog/", moved("/changelog/")],
  ["/guide/changelog.html", moved("/changelog/")],
  // The shared include partials were public pages until they became _-prefixed.
  ...Array.flatMap(["downloads", "joining"], (page) =>
    Array.map(["", "/", ".html"], (suffix) => [`/guide/includes/${page}${suffix}`, moved(`/connect/${page}`)] as const)),
]);

/**
 * Connect's docs were at /guide/: links in the Connect plugin, old posts and other sites still point there. Every page that
 * was there has its own 301 above; any other path under it goes to Connect's docs overview rather than a 404.
 */
const guideFallback = moved("/connect/overview");
/** The redirect of a path on minekube.com, if it has one. */
const redirectOf = (pathname: string): Redirect | undefined =>
  redirects.get(pathname) ?? (pathname === "/guide" || String.startsWith("/guide/")(pathname) ? guideFallback : undefined);

// Interim until minekube/website#116 routes /browser to the directory. Remove then, together with its test.
const browserRedirect: Redirect = { status: 302, destination: "/connect/advertising#browser-hub" };
const isBrowserPath = (pathname: string) => pathname === "/browser" || String.startsWith("/browser/")(pathname);

/**
 * The site moved from connect.minekube.com to minekube.com. A request on the old host gets one redirect to the same
 * page on minekube.com: a moved page straight to its new path, a .html path to its clean URL, and the old host's home
 * page, the Connect landing, to /connect/. Off-site redirects (Discord) go straight there. The Bedrock verifier
 * metadata stays on the old host: the Connect plugin pins it as its metadata origin.
 */
export const legacyHost = "connect.minekube.com";
export const siteOrigin = "https://minekube.com";
const legacyHomes: ReadonlySet<string> = new Set(["/", "/index.html", "/index"]);
const verifierMetadata = "/.well-known/minekube-connect/";
/** The Connect watch serves the verifier metadata; the Worker passes its answers through. */
const watchOrigin = "https://watch-connect.minekube.net";

/** Leading slashes collapse, so "//evil.example/x" can never become a protocol-relative off-site Location. */
const collapseSlashes = String.replace(/^\/+/, "/");

/** The clean URL of a .html path. */
const canonicalPath = (rawPathname: string) => {
  const pathname = collapseSlashes(rawPathname);
  return String.endsWith("/index.html")(pathname)
    ? String.slice(0, -"index.html".length)(pathname)
    : String.slice(0, -".html".length)(pathname);
};

/** Where a path on another of Minekube's hosts goes on minekube.com, its home page going to `home`. */
const hostRedirect = (pathname: string, home: string): Redirect => {
  const own = isBrowserPath(pathname) ? browserRedirect : redirectOf(pathname);
  if (own !== undefined && !String.startsWith("/")(own.destination)) return own;
  const path = own?.destination
    ?? (legacyHomes.has(pathname) ? home : String.endsWith(".html")(pathname) ? canonicalPath(pathname) : collapseSlashes(pathname));
  return { status: own?.status ?? 301, destination: siteOrigin + path };
};

/** Where a path on the old host goes on minekube.com. */
export const legacyRedirect = (pathname: string): Redirect => hostRedirect(pathname, "/connect/");

/**
 * Other names of the site: www.minekube.com, and minekube.dev, which is Minekube's too, so nobody else can put a
 * developer site there. Every path goes to the same page on minekube.com, in one hop like the old host's, and the
 * home page to minekube.com's.
 */
export const aliasHosts: ReadonlySet<string> = new Set(["www.minekube.com", "minekube.dev", "www.minekube.dev"]);

const pagesHeaders = {
  "access-control-allow-origin": "*",
  "referrer-policy": "strict-origin-when-cross-origin",
} as const;

/** A redirect as Pages answered it: a short text body with its length, none for HEAD. */
const redirectResponse = (request: Request, redirect: Redirect, search: string) => {
  const location = `${redirect.destination}${search}`;
  const headers = new Headers({
    ...pagesHeaders,
    "content-type": "text/plain;charset=UTF-8",
    location,
    "x-content-type-options": "nosniff",
  });
  if (request.method === "HEAD") return new Response(null, { status: redirect.status, headers });
  const body = `Redirecting to ${location}`;
  headers.set("content-length", `${new TextEncoder().encode(body).byteLength}`);
  return new Response(body, { status: redirect.status, headers });
};

/** `/page.html` -> 308 `/page`, as Pages did, without a body. */
const canonicalResponse = (request: Request, url: URL) => {
  const headers = new Headers({ ...pagesHeaders, location: `${canonicalPath(url.pathname)}${url.search}` });
  if (request.method !== "HEAD") headers.set("content-length", "0");
  return new Response(null, { status: 308, headers });
};

const isTextType = (mediaType: string) =>
  String.startsWith("text/")(mediaType) || mediaType === "application/javascript" || mediaType === "application/x-javascript";

/** A text type without a charset is UTF-8, as Pages said. */
const shouldAddUtf8Charset = (contentType: string | null): contentType is string => {
  if (contentType === null || contentType === "" || String.includes("charset=")(String.toLowerCase(contentType))) return false;
  const [mediaType] = String.split(contentType, ";");
  return isTextType(String.toLowerCase(String.trim(mediaType)));
};

/** The response headers Pages added to every file it served. */
export const normalizePagesResponse = (response: Response): Response => {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (response.status === 404) headers.set("cache-control", "no-store");
  const contentType = headers.get("content-type");
  if ((contentType === null || contentType === "") && response.status >= 300 && response.status < 400 && headers.has("location")) {
    headers.set("content-type", "text/plain;charset=UTF-8");
  } else if (shouldAddUtf8Charset(contentType)) {
    headers.set("content-type", `${contentType}; charset=utf-8`);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

/** A page's Markdown twin: one exact Markdown type, and the HTML page as its canonical copy, so it is not indexed. */
const markdownResponse = (response: Response, url: URL) => {
  const normalized = normalizePagesResponse(response);
  const headers = new Headers(normalized.headers);
  headers.set("content-type", "text/markdown; charset=utf-8");
  headers.set("link", `<${url.origin}${String.replace(/\.md$/, "")(url.pathname)}>; rel="canonical"`);
  return new Response(normalized.body, { status: normalized.status, statusText: normalized.statusText, headers });
};

/**
 * The CLI's installers (src/pages/install.ts, install.ps1.ts), files without a type Cloudflare knows: plain text, so
 * `curl … | bash` and `irm … | iex` read them and a browser shows them rather than downloading them.
 */
export const installerPaths: ReadonlySet<string> = new Set(["/install", "/install.ps1"]);

const plainTextResponse = (response: Response) => {
  const normalized = normalizePagesResponse(response);
  const headers = new Headers(normalized.headers);
  headers.set("content-type", "text/plain; charset=utf-8");
  return new Response(normalized.body, { status: normalized.status, statusText: normalized.statusText, headers });
};

/** An origin did not answer. */
export class OriginError extends Schema.TaggedError<OriginError, { readonly brand: unique symbol }>()("OriginError", {
  origin: Schema.Literals(["assets", "watch"]),
  cause: Schema.Defect(),
}) {}

/** Where the Worker's responses come from besides itself. */
export class Origins extends Context.Service<Origins, {
  /** The site's files: Cloudflare's assets binding, with auto-trailing-slash HTML handling. */
  readonly assets: (request: Request) => Effect.Effect<Response, OriginError>;
  /** The Connect watch, for the Bedrock verifier metadata. */
  readonly watch: (request: Request) => Effect.Effect<Response, OriginError>;
  /**
   * The old site, such as `https://connect.minekube.com`, which a path this site does not have is sent to, as it was
   * before this site took the name: old links keep working until the old site's pages move. None, the branded 404.
   */
  readonly legacy: Option.Option<string>;
}>()("@minekube/website/worker/Website/Origins") {}

/**
 * The verifier metadata is proxied to the Connect watch, so the connect-java plugin's pinned metadata origin
 * (connect.minekube.com) resolves both the v1 identity keys and the v2 Bedrock principal key. The watch serves the
 * canonical responses with Cache-Control and ETag; its answers, 404s included (when signing is not configured), pass
 * through untouched, so plugin capability checks see what direct watch access sees.
 */
const verifierResponse = Effect.fn(function* (request: Request, url: URL) {
  const origins = yield* Origins;
  const upstream = yield* origins.watch(
    new Request(`${watchOrigin}${url.pathname}${url.search}`, { method: request.method, headers: request.headers }),
  );
  const headers = new Headers(upstream.headers);
  headers.set("access-control-allow-origin", "*");
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
});

/**
 * The branded 404: the site's /404 page, fetched plainly (no conditional or range headers, which would turn it into a
 * 304 or 206), with the 404 status and a body of known length.
 */
const notFoundResponse = Effect.fn(function* (request: Request) {
  const origins = yield* Origins;
  const page = yield* origins.assets(new Request(new URL("/404", request.url), { method: "GET" }));
  const body = yield* Effect.tryPromise({ try: () => page.arrayBuffer(), catch: (cause) => OriginError.make({ origin: "assets", cause }) });
  const headers = new Headers(page.headers);
  headers.set("content-length", `${body.byteLength}`);
  return normalizePagesResponse(new Response(body, { status: 404, headers }));
});

/** The answer to a request for minekube.com (or its old host, www.minekube.com or minekube.dev). */
export const respond = Effect.fn("Website.respond")(function* (request: Request) {
  const url = new URL(request.url);
  if (url.hostname === legacyHost && !String.startsWith(verifierMetadata)(url.pathname)) {
    const redirect = legacyRedirect(url.pathname);
    // a destination with its own #fragment keeps it last; the query would land inside the fragment
    return redirectResponse(request, redirect, String.includes("#")(redirect.destination) ? "" : url.search);
  }
  if (aliasHosts.has(url.hostname)) {
    const redirect = hostRedirect(url.pathname, "/");
    return redirectResponse(request, redirect, String.includes("#")(redirect.destination) ? "" : url.search);
  }
  if (isBrowserPath(url.pathname)) return redirectResponse(request, browserRedirect, "");
  const redirect = redirectOf(url.pathname);
  if (redirect !== undefined) return redirectResponse(request, redirect, url.search);
  if (String.startsWith(verifierMetadata)(url.pathname)) return yield* verifierResponse(request, url);
  if (String.endsWith(".html")(url.pathname)) return canonicalResponse(request, url);

  const origins = yield* Origins;
  const response = yield* origins.assets(request);
  if (response.status === 404) {
    // Found or not, the old site answers what this one lacks, for now: a 302, so the path comes back once it is here.
    if (Option.isSome(origins.legacy)) return redirectResponse(request, { status: 302, destination: `${origins.legacy.value}${collapseSlashes(url.pathname)}` }, url.search);
    return yield* notFoundResponse(request);
  }
  if (installerPaths.has(url.pathname)) return plainTextResponse(response);
  return String.endsWith(".md")(url.pathname) ? markdownResponse(response, url) : normalizePagesResponse(response);
});
