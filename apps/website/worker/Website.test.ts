import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "bun:test";
import { Array, ConfigProvider, Effect, FileSystem, Option, Path, Result, String } from "effect";
import { installerReleases, renderInstaller } from "../src/installers.ts";
import * as Website from "./Website.ts";

// The site's contract with every link people still use: redirects, the old host, canonical .html URLs, content types
// and the branded 404, tested against fake origins.

const origin = "https://minekube.com";
const invite = "https://discord.com/invite/6vMDqWE";
const root = `${import.meta.dir}/..`;

const unreachable = (reason: string) => () => Effect.die(new Error(reason));

/** The Worker's answer with `assets` (and `watch`) as its origins. */
const respond = (
  request: Request,
  assets: (request: Request) => Effect.Effect<Response, Website.OriginError>,
  watch: (request: Request) => Effect.Effect<Response, Website.OriginError> = unreachable("unexpected network fetch"),
  legacy: Option.Option<string> = Option.none(),
) => Website.respond(request).pipe(Effect.provideService(Website.Origins, { assets, watch, legacy }));

const answer = (response: Response) => () => Effect.succeed(response);
const text = (response: Response) => Effect.promise(() => response.text());
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

/** The rule for `path` in `_headers`, up to the blank line that ends it. */
const headerRule = (headers: string, path: string) => {
  const [, ...after] = String.split(headers, `\n${path}\n`);
  return Array.match(after, { onEmpty: () => "", onNonEmpty: ([rule]) => Array.headNonEmpty(String.split(rule, "\n\n")) });
};

describe("redirects", () => {
  it("keep the Pages headers and contract in public/_headers, and no _redirects file", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const headers = yield* fs.readFileString(`${root}/public/_headers`);
      expect(headers).toMatch(/\/\*\n {2}Access-Control-Allow-Origin: \*\n {2}X-Content-Type-Options: nosniff\n {2}Referrer-Policy: strict-origin-when-cross-origin/);
      // The Worker runs first for every request, so it alone redirects: a _redirects file would never be read.
      const redirectsFile = yield* fs.exists(`${root}/public/_redirects`);
      expect(redirectsFile).toBe(false);
      for (const path of ["/", "/blog/", "/blog/gate-api", "/blog/gate-lite", "/blog/managed-bedrock-support", "/blog/minekube-ai-support-loop", "/blog/minekube-browser-apis-agents", "/blog/minekube-control-plane", "/plans", "/team"]) {
        expect(headerRule(headers, path), `HTML charset header rule for ${path}`).toContain("  Content-Type: text/html; charset=utf-8");
      }
      for (const path of ["/connect/*", "/changelog/*"]) {
        expect(headerRule(headers, path), `${path} must not overlap generated Markdown route content types`).not.toContain("  Content-Type");
      }
      expect(headerRule(headers, "/*.css")).toContain("  Content-Type: text/css; charset=utf-8");
      expect(headerRule(headers, "/*.js")).toContain("  Content-Type: application/javascript");
      expect(headerRule(headers, "/*.jpeg")).toContain("  cache-control: public, max-age=14400, must-revalidate");
      expect(headerRule(headers, "/*.md"), "Markdown routes set one exact Markdown content type").toContain("  Content-Type: text/markdown; charset=utf-8");
      // Cloudflare serves .rss as application/octet-stream, which nosniff makes a download
      for (const path of ["/feed.rss", "/changelog.rss"]) {
        expect(headerRule(headers, path), `RSS content type for ${path}`).toContain("  Content-Type: application/rss+xml; charset=utf-8");
      }
    })));

  it("keep published URLs the build no longer emits working", () => {
    for (const [source, destination] of [["/sitemap.xml", "/sitemap-index.xml"], ["/plans.md", "/plans"], ["/credits", "/blog/minekube-and-akua"], ["/credits.md", "/blog/minekube-and-akua"]] as const) {
      expect(Website.redirects.get(source), `redirect for ${source}`).toEqual({ status: 301, destination });
    }
  });

  it("are site paths that land on a site path or an https URL, with 301 or 302", () => {
    for (const [source, { status, destination }] of Website.redirects) {
      expect(source).toMatch(/^\/(?!\/)/);
      expect(new URL(source, origin).pathname).toBe(source);
      expect(destination).toMatch(/^(?:\/(?!\/)|https:\/\/)/);
      expect([301, 302], `house rule: use 301 or 302: ${source}`).toContain(status);
    }
  });

  it("reach a source route in one hop", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const files = Effect.fn(function* (dir: string) {
        const entries = yield* fs.readDirectory(dir, { recursive: true });
        const kinds = yield* Effect.forEach(entries, (entry) => Effect.map(fs.stat(path.join(dir, entry)), (info) => [entry, info.type] as const), { concurrency: "unbounded" });
        return Array.map(Array.filter(kinds, ([, type]) => type === "File"), ([entry]) => String.replaceAll("\\", "/")(entry));
      });
      // The sitemap integration emits the index (only a build proves that); scripts/check-llms.ts verifies the
      // generated Games Markdown route after every build.
      const routes = new Set(["/sitemap-index.xml", "/games.md"]);
      for (const file of yield* files(`${root}/public`)) {
        if (file !== "_headers" && file !== "_redirects") routes.add(`/${file}`);
      }
      for (const file of yield* files(`${root}/src/content/docs`)) {
        if (!/\.mdx?$/.test(file)) continue;
        const page = String.replace(/\/index$/, "/")(String.replace(/\.mdx?$/, "")(`/${file}`));
        routes.add(page);
        // its Markdown twin (scripts/check-llms.ts checks the generated routes after every build)
        routes.add(`${String.replace(/\/$/, "")(page)}.md`);
      }
      for (const file of yield* files(`${root}/src/pages`)) {
        if (/\.(ts|astro)$/.test(file) && !String.includes("[")(file)) {
          routes.add(String.replace(/\/index$/, "/")(String.replace(/\.(ts|astro)$/, "")(`/${file}`)));
        }
      }
      for (const [source, { destination }] of Website.redirects) {
        const url = new URL(destination, origin);
        if (url.origin !== origin) continue;
        expect(Website.redirects.has(url.pathname), `redirect chain or loop: ${source} -> ${destination}`).toBe(false);
        expect(routes.has(url.pathname), `missing target: ${source} -> ${destination}`).toBe(true);
      }
    })));

  it("are answered before the assets, with the Pages headers, the query and a sized body", () =>
    run(Effect.gen(function* () {
      const assets = unreachable("redirect requests must not reach the asset binding");
      const cases = [
        ["/discord", 302, invite],
        ["/discord/", 302, invite],
        ["/guide/games/", 301, "/games/"],
        ["/guide/games.md", 301, "/games.md"],
        ["/games/network", 301, "/cloud/clusters/network"],
        ["/games/network/", 301, "/cloud/clusters/network"],
        ["/games/network.html", 301, "/cloud/clusters/network"],
        ["/games/kubernetes", 301, "/cloud/clusters/kubernetes"],
        ["/games/packaging.md", 301, "/cloud/packages/packaging.md"],
        ["/games/share/index.html", 301, "/cloud/packages/share"],
        ["/games/get-players", 301, "/cloud/servers/get-players"],
        ["/games/paper-quickstart", 301, "/cloud/servers/paper-quickstart"],
        // the docs split by product: a moved page, and a page that moved before, both in one hop
        ["/guide/networks/", 301, "/networks/"],
        ["/guide/networks/labels.md", 301, "/networks/labels.md"],
        ["/guide/networks/concepts/relay", 301, "/relays/"],
        ["/games/labels", 301, "/networks/labels"],
        ["/games/reference/cli.html", 301, "/cli/"],
        ["/overview", 301, "/fundamentals/"],
        ["/guide/changelog", 301, "/changelog/"],
        ["/guide/changelog/", 301, "/changelog/"],
        ["/guide/changelog.html", 301, "/changelog/"],
        ["/guide/includes/downloads", 301, "/connect/downloads"],
        // the Connect docs moved from /guide/ under their product, /connect/
        ["/guide/", 301, "/connect/overview"],
        ["/guide/index.html", 301, "/connect/overview"],
        ["/guide/quick-start", 301, "/connect/quick-start"],
        ["/guide/downloads.md", 301, "/connect/downloads"],
        ["/guide/connectors/plugin.html", 301, "/connect/connectors/plugin"],
        ["/guide/connectors/", 301, "/connect/connectors/"],
        // a path under /guide/ that was never a page there lands on Connect's docs overview, not a 404
        ["/guide/api/clients", 301, "/connect/overview"],
        ["/guide/no-such-page.html", 301, "/connect/overview"],
        ["/guide/includes/joining.html", 301, "/connect/joining"],
      ] as const;
      for (const [path, status, destination] of cases) {
        const response = yield* respond(new Request(`${origin}${path}?source=test`), assets);
        const location = `${destination}?source=test`;
        const body = `Redirecting to ${location}`;
        expect(response.status).toBe(status);
        expect(response.headers.get("location")).toBe(location);
        expect(response.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
        expect(response.headers.get("content-length")).toBe(`${new TextEncoder().encode(body).byteLength}`);
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
        const responseBody = yield* text(response);
        expect(responseBody).toBe(body);

        const head = yield* respond(new Request(`${origin}${path}`, { method: "HEAD" }), assets);
        expect(head.status).toBe(status);
        expect(head.headers.get("location")).toBe(destination);
        expect(head.headers.get("content-length")).toBeNull();
        const headBody = yield* text(head);
        expect(headBody).toBe("");
      }
    })));

  it("send /browser paths to the Browser Hub without the query", () =>
    run(Effect.gen(function* () {
      for (const path of ["/browser", "/browser/", "/browser/some-server?x=1"]) {
        const response = yield* respond(new Request(`${origin}${path}`), unreachable("browser redirects must not reach the asset binding"));
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/connect/advertising#browser-hub");
      }
      for (const path of ["/browserx", "/browser-foo"]) {
        const response = yield* respond(new Request(`${origin}${path}`), answer(new Response("", { status: 404 })));
        expect(response.status, path).toBe(404);
      }
    })));

  it("keep status and Location for the launch paths through production routing", () =>
    run(Effect.gen(function* () {
      const notFound = "<h1>Page not found</h1>";
      const assets = (request: Request) => Effect.sync(() => {
        const { pathname } = new URL(request.url);
        if (pathname === "/404") return new Response(notFound);
        // A colliding asset must never shadow the interim Worker redirect.
        if (pathname === "/browser") return new Response("shadowed asset");
        return new Response(null, { status: 404 });
      });
      const cases = [
        ["/browser", 302, "/connect/advertising#browser-hub"],
        ["/discord", 302, invite],
        ["/discord/", 302, invite],
        ["/guide/changelog", 301, "/changelog/"],
        ["/guide/changelog/", 301, "/changelog/"],
        ["/guide/changelog.html", 301, "/changelog/"],
        ["/guide/includes/downloads", 301, "/connect/downloads"],
        ["/guide/includes/downloads/", 301, "/connect/downloads"],
        ["/guide/includes/downloads.html", 301, "/connect/downloads"],
        ["/guide/includes/joining", 301, "/connect/joining"],
        ["/guide/includes/joining/", 301, "/connect/joining"],
        ["/guide/includes/joining.html", 301, "/connect/joining"],
        ["/.well-known/llms.txt", 301, "/llms.txt"],
        ["/.well-known/llms-full.txt", 301, "/llms-full.txt"],
        ["/sitemap.xml", 301, "/sitemap-index.xml"],
        ["/plans.md", 301, "/plans"],
        ["/credits", 301, "/blog/minekube-and-akua"],
        ["/credits.md", 301, "/blog/minekube-and-akua"],
        ["/unknown-launch-path", 404, null],
      ] as const;
      for (const [path, status, location] of cases) {
        const response = yield* respond(new Request(new URL(path, origin)), assets);
        expect(response.status, path).toBe(status);
        expect(response.headers.get("location"), path).toBe(location);
        if (status === 404) {
          const body = yield* text(response);
          expect(body).toBe(notFound);
        }
      }
    })));
});

describe("www.minekube.com and minekube.dev", () => {
  it("send every path to the same page on minekube.com in one hop", () =>
    run(Effect.gen(function* () {
      const assets = unreachable("requests on another name must not reach the asset binding");
      const cases = [
        ["www.minekube.com", "/", 301, `${origin}/`],
        ["www.minekube.com", "/connect/downloads?ref=x", 301, `${origin}/connect/downloads?ref=x`],
        ["minekube.dev", "/", 301, `${origin}/`],
        ["minekube.dev", "/games/?ref=x", 301, `${origin}/games/?ref=x`],
        ["www.minekube.dev", "/guide/quick-start.html", 301, `${origin}/connect/quick-start`],
        ["minekube.dev", "/games/cli", 301, `${origin}/cli/`],
        ["minekube.dev", "/discord", 302, invite],
        ["minekube.dev", "//evil.example/x", 301, `${origin}/evil.example/x`],
      ] as const;
      for (const [host, path, status, location] of cases) {
        const response = yield* respond(new Request(`https://${host}${path}`), assets);
        expect(response.status, path).toBe(status);
        expect(response.headers.get("location"), path).toBe(location);
      }
    })));
});

describe("connect.minekube.com", () => {
  it("redirects every path to the same page on minekube.com in one hop", () =>
    run(Effect.gen(function* () {
      const assets = unreachable("requests on the old host must not reach the asset binding");
      const cases = [
        // the old home page was the Connect landing
        ["/", 301, `${origin}/connect/`],
        ["/?ref=x", 301, `${origin}/connect/?ref=x`],
        ["/index.html", 301, `${origin}/connect/`],
        ["/guide/", 301, `${origin}/connect/overview`],
        ["/guide/quick-start", 301, `${origin}/connect/quick-start`],
        ["/guide/quick-start?ref=x", 301, `${origin}/connect/quick-start?ref=x`],
        ["/guide/quick-start.md", 301, `${origin}/connect/quick-start.md`],
        ["/games/", 301, `${origin}/games/`],
        ["/blog/gate-lite", 301, `${origin}/blog/gate-lite`],
        ["/changelog/", 301, `${origin}/changelog/`],
        ["/llms.txt", 301, `${origin}/llms.txt`],
        ["/feed.rss", 301, `${origin}/feed.rss`],
        ["/_astro/index.css", 301, `${origin}/_astro/index.css`],
        // .html paths and moved pages land on their final URL, not on a second redirect
        ["/guide/quick-start.html", 301, `${origin}/connect/quick-start`],
        ["/guide/connectors/index.html", 301, `${origin}/connect/connectors/`],
        ["/guide/games", 301, `${origin}/games/`],
        ["/games/network", 301, `${origin}/cloud/clusters/network`],
        ["/sitemap.xml", 301, `${origin}/sitemap-index.xml`],
        ["/plans.md?ref=x", 301, `${origin}/plans?ref=x`],
        // off-site and interim redirects keep their own status and target
        ["/discord", 302, invite],
        ["/browser?ref=x", 302, `${origin}/connect/advertising#browser-hub`],
        // never protocol-relative, never off-site
        ["//evil.example/x", 301, `${origin}/evil.example/x`],
      ] as const;
      for (const [path, status, location] of cases) {
        const response = yield* respond(new Request(`https://connect.minekube.com${path}`), assets);
        expect(response.status, path).toBe(status);
        expect(response.headers.get("location"), path).toBe(location);
        const head = yield* respond(new Request(`https://connect.minekube.com${path}`, { method: "HEAD" }), assets);
        expect(head.status, path).toBe(status);
        expect(head.headers.get("location"), path).toBe(location);
        const headBody = yield* text(head);
        expect(headBody).toBe("");
      }
    })));

  it("keeps serving the Bedrock verifier metadata the Connect plugin pins, from the watch", () =>
    run(Effect.gen(function* () {
      const body = '{"issuer":"minekube-connect","trust_domain":"urn:minekube:connect:production","keys":[{"kid":"v2-2026-08"}]}';
      const calls: { readonly url: string; readonly method: string }[] = [];
      const response = yield* respond(
        new Request("https://connect.minekube.com/.well-known/minekube-connect/bedrock-principal-v2.json"),
        unreachable("the metadata must not come from the assets"),
        (request) => Effect.sync(() => {
          calls.push({ url: request.url, method: request.method });
          return new Response(body, { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
        }),
      );
      expect(calls).toEqual([{ url: "https://watch-connect.minekube.net/.well-known/minekube-connect/bedrock-principal-v2.json", method: "GET" }]);
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("cache-control")).toBe("public, max-age=300");
      const responseBody = yield* text(response);
      expect(responseBody).toBe(body);
    })));

  it("passes the watch's 404s for the verifier metadata through unchanged", () =>
    run(Effect.gen(function* () {
      const response = yield* respond(
        new Request("https://connect.minekube.com/.well-known/minekube-connect/bedrock-principal-v2.json"),
        unreachable("the metadata must not come from the assets"),
        answer(new Response("not found", { status: 404 })),
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      const responseBody = yield* text(response);
      expect(responseBody).toBe("not found");
    })));
});

describe("canonical HTML URLs", () => {
  it("redirect .html paths with 308, as Pages did", () =>
    run(Effect.gen(function* () {
      const assets = unreachable("canonical redirects must not reach the asset binding");
      for (const [path, destination] of [["/index.html", "/"], ["/connect/topologies.html", "/connect/topologies"], ["/connect/connectors/index.html", "/connect/connectors/"], ["/blog/index.html", "/blog/"]] as const) {
        const response = yield* respond(new Request(`${origin}${path}?source=test`), assets);
        expect(response.status).toBe(308);
        expect(response.headers.get("location")).toBe(`${destination}?source=test`);
        expect(response.headers.get("content-length")).toBe("0");
        expect(response.headers.get("content-type")).toBeNull();
        expect(response.headers.get("x-content-type-options")).toBeNull();
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
        const responseBody = yield* text(response);
        expect(responseBody).toBe("");

        const head = yield* respond(new Request(`${origin}${path}`, { method: "HEAD" }), assets);
        expect(head.status).toBe(308);
        expect(head.headers.get("location")).toBe(destination);
        expect(head.headers.get("content-length")).toBeNull();
        const headBody = yield* text(head);
        expect(headBody).toBe("");
      }
    })));

  it("never point off-site", () =>
    run(Effect.gen(function* () {
      for (const path of ["//example.com/x.html", "///example.com/x.html", "//example.com/index.html"]) {
        const response = yield* respond(new Request(`${origin}${path}`), unreachable("canonical redirects must not reach the asset binding"));
        expect(response.status).toBe(308);
        expect(response.headers.get("location"), path).toMatch(/^\/(?!\/)/);
      }
    })));
});

describe("files", () => {
  it("keep the Pages headers, with a UTF-8 charset on text and no-store on 404s", () =>
    run(Effect.gen(function* () {
      const html = Website.normalizePagesResponse(new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
      expect(html.headers.get("access-control-allow-origin")).toBe("*");
      expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(html.headers.get("x-content-type-options")).toBe("nosniff");
      expect(html.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");

      const encoded = Website.normalizePagesResponse(new Response("already encoded", { headers: { "content-type": "Text/Plain; Charset=UTF-8" } }));
      expect(encoded.headers.get("content-type")).toBe("Text/Plain; Charset=UTF-8");

      const missing = Website.normalizePagesResponse(new Response("missing", { status: 404, headers: { "cache-control": "public, max-age=0, must-revalidate", "content-type": "text/html" } }));
      expect(missing.headers.get("cache-control")).toBe("no-store");

      const redirect = Website.normalizePagesResponse(new Response("redirecting", { status: 301, headers: { location: "/changelog/", "content-type": "text/plain" } }));
      expect(redirect.status).toBe(301);
      expect(redirect.headers.get("location")).toBe("/changelog/");
      expect(redirect.headers.get("content-type")).toBe("text/plain; charset=utf-8");

      const assetRedirect = Website.normalizePagesResponse(new Response(null, { status: 302, headers: { location: invite } }));
      expect(assetRedirect.headers.get("location")).toBe(invite);
      expect(assetRedirect.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
      yield* Effect.void;
    })));

  it("give HTML and its Markdown twin one exact content type below clean-URL trees", () =>
    run(Effect.gen(function* () {
      const assets = (request: Request) => Effect.sync(() =>
        String.endsWith(".md")(new URL(request.url).pathname)
          ? new Response("# Bedrock", { headers: { "content-type": "text/markdown; charset=utf-8, text/html; charset=utf-8" } })
          : new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
      for (const [path, type] of [["/connect/bedrock", "text/html; charset=utf-8"], ["/changelog/", "text/html; charset=utf-8"], ["/connect/bedrock.md", "text/markdown; charset=utf-8"]] as const) {
        const response = yield* respond(new Request(`${origin}${path}`), assets);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(type);
      }
      const markdown = yield* respond(new Request(`${origin}/connect/bedrock.md`), assets);
      expect(markdown.headers.get("link")).toBe(`<${origin}/connect/bedrock>; rel="canonical"`);
    })));
});

describe("the CLI's installers", () => {
  it("serve /install and /install.ps1 as plain text, filled in with the releases they install from", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sources = {
        "/install": yield* fs.readFileString(`${root}/../../tools/minekube-cli/install.sh`),
        "/install.ps1": yield* fs.readFileString(`${root}/../../tools/minekube-cli/install.ps1`),
      };
      const release = { releases: "https://github.com/example/fork/releases" };
      // Cloudflare has no type for either file: an extensionless one, and .ps1.
      const assets = (request: Request) => Effect.sync(() => {
        const { pathname } = new URL(request.url);
        return pathname === "/install" || pathname === "/install.ps1"
          ? new Response(renderInstaller({ source: sources[pathname], ...release }), { headers: { "content-type": "application/octet-stream" } })
          : new Response(null, { status: 404 });
      });
      for (const path of ["/install", "/install.ps1"] as const) {
        const response = yield* respond(new Request(`${origin}${path}`), assets);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        const body = yield* text(response);
        expect(body).toContain("https://github.com/example/fork/releases");
        expect(body).not.toContain("__MINEKUBE_");
      }
    })));

  const releasesWith = (env: Record<string, string>) =>
    Effect.runSync(installerReleases.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })), Effect.result));

  it("install from Minekube's releases, a fork's when GitHub Actions builds its site, or the ones SITE_INSTALLER_RELEASES names", () => {
    expect(releasesWith({})).toEqual(Result.succeed("https://github.com/minekube/minekube/releases"));
    expect(releasesWith({ GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "example/fork" }))
      .toEqual(Result.succeed("https://github.com/example/fork/releases"));
    expect(releasesWith({ GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "example/fork", SITE_INSTALLER_RELEASES: "https://git.example.com/mk/releases/" }))
      .toEqual(Result.succeed("https://git.example.com/mk/releases"));
    // Which release to install is the person's choice when they run an installer, never the build's.
    expect(releasesWith({ MINEKUBE_VERSION: "v1" })).toEqual(Result.succeed("https://github.com/minekube/minekube/releases"));
  });

  it("fail the build for releases that are not https or carry characters a script could read as code", () => {
    const unsafe = ["http://github.com/example/fork/releases", "https://example.com/$(id)", "https://example.com/';calc;'", "https://example.com/a b", "ftp://example.com"];
    for (const releases of unsafe) expect(Result.isFailure(releasesWith({ SITE_INSTALLER_RELEASES: releases })), releases).toBe(true);
    expect(Result.isFailure(releasesWith({ GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "example/$(id)" }))).toBe(true);
  });

  it("fill in the releases as they are, `$` patterns and all", () => {
    expect(renderInstaller({ source: "a='__MINEKUBE_RELEASES__' b=__MINEKUBE_RELEASES__", releases: "https://x/$&$1$$" }))
      .toBe("a='https://x/$&$1$$' b=https://x/$&$1$$");
  });
});

describe("the old site", () => {
  const legacy = Option.some("https://connect.minekube.com");
  const assets = (request: Request) => Effect.sync(() => {
    const { pathname } = new URL(request.url);
    if (pathname === "/connect/downloads") return new Response("downloads");
    if (pathname === "/404") return new Response("<h1>Page not found</h1>");
    return new Response(null, { status: 404 });
  });

  it("answers, with a 302 to the same path and query, what this site does not have", () =>
    run(Effect.gen(function* () {
      const cases = [
        ["/pricing", "https://connect.minekube.com/pricing"],
        ["/blog/missing?ref=x", "https://connect.minekube.com/blog/missing?ref=x"],
        ["//evil.example/x", "https://connect.minekube.com/evil.example/x"],
        ["/old-page.html", null],
      ] as const;
      for (const [path, location] of cases) {
        const response = yield* respond(new Request(`${origin}${path}`), assets, unreachable("unexpected network fetch"), legacy);
        // a .html path becomes its clean URL first, which the old site then answers
        expect(response.status, path).toBe(location === null ? 308 : 302);
        expect(response.headers.get("location"), path).toBe(location ?? "/old-page");
      }
    })));

  it("never shadows this site's own pages and redirects", () =>
    run(Effect.gen(function* () {
      const page = yield* respond(new Request(`${origin}/connect/downloads`), assets, unreachable("unexpected network fetch"), legacy);
      expect(page.status).toBe(200);
      const moved = yield* respond(new Request(`${origin}/guide/changelog`), assets, unreachable("unexpected network fetch"), legacy);
      expect(moved.headers.get("location")).toBe("/changelog/");
      // Connect's old docs path goes to its docs on this site, never to the old site
      const guide = yield* respond(new Request(`${origin}/guide/missing`), assets, unreachable("unexpected network fetch"), legacy);
      expect(guide.headers.get("location")).toBe("/connect/overview");
    })));
});

describe("the branded 404", () => {
  const brandedBody = "<!doctype html><h1>Page not found</h1>";

  it("is the site's /404 page with the Pages cache contract", () =>
    run(Effect.gen(function* () {
      const requested: string[] = [];
      const response = yield* respond(new Request(`${origin}/missing-page`), (request) => Effect.sync(() => {
        const { pathname } = new URL(request.url);
        requested.push(pathname);
        return pathname === "/404"
          ? new Response(brandedBody, { headers: { "content-type": "text/html; charset=utf-8" } })
          : new Response("generic asset miss", { status: 404 });
      }));
      expect(requested).toEqual(["/missing-page", "/404"]);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const responseBody = yield* text(response);
      expect(responseBody).toBe(brandedBody);
    })));

  it("is fetched without the request's conditional and range headers", () =>
    run(Effect.gen(function* () {
      const requests: Request[] = [];
      const response = yield* respond(
        new Request(`${origin}/missing-page`, { headers: { "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT", "if-none-match": '"cached-404"', range: "bytes=0-11" } }),
        (request) => Effect.sync(() => {
          requests.push(request);
          if (new URL(request.url).pathname !== "/404") return new Response("generic asset miss", { status: 404 });
          if (request.headers.has("range")) return new Response(String.slice(0, 12)(brandedBody), { status: 206, headers: { "content-length": "12", "content-range": "bytes 0-11/39" } });
          if (request.headers.has("if-none-match")) return new Response(null, { status: 304 });
          return new Response(brandedBody, { headers: { "content-type": "text/html; charset=utf-8" } });
        }),
      );
      expect(response.status).toBe(404);
      const responseBody = yield* text(response);
      expect(responseBody).toBe(brandedBody);
      const [, notFound] = requests;
      expect(notFound?.method).toBe("GET");
      expect(notFound?.headers.get("if-modified-since")).toBeNull();
      expect(notFound?.headers.get("if-none-match")).toBeNull();
      expect(notFound?.headers.get("range")).toBeNull();
    })));

  it("has a body of known length for GET and HEAD", () =>
    run(Effect.gen(function* () {
      const length = `${new TextEncoder().encode(brandedBody).byteLength}`;
      const assets = (request: Request) => Effect.sync(() =>
        new URL(request.url).pathname === "/404"
          ? new Response(brandedBody, { headers: { "content-type": "text/html; charset=utf-8" } })
          : new Response("generic asset miss", { status: 404 }));
      const response = yield* respond(new Request(`${origin}/missing-page`), assets);
      const head = yield* respond(new Request(`${origin}/missing-page`, { method: "HEAD" }), assets);
      expect(response.headers.get("content-length")).toBe(length);
      expect(head.headers.get("content-length")).toBe(length);
      const responseBody = yield* text(response);
      expect(responseBody).toBe(brandedBody);
    })));
});
