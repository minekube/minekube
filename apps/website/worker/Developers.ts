/**
 * developers.minekube.com is an archived hostname, kept only for external links that cannot be updated
 * (`infra/src/Developers.ts`). The one link that still matters, the Connect download, gets a real HTTP redirect to the
 * Spigot jar of the latest connect-java release (the mutable `latest` asset its release workflow maintains); every
 * other path keeps the old catch-all page, which sends the browser to minekube.com.
 */
export const connectSpigotDownload = "https://github.com/minekube/connect-java/releases/download/latest/connect-spigot.jar";

const legacyHomepage = `<!DOCTYPE html><meta http-equiv="Refresh" content="0; url='https://minekube.com'" />`;
const downloadPaths: ReadonlySet<string> = new Set(["/connect/download", "/connect/download/"]);

/** The answer to a request for developers.minekube.com. */
export const respondDevelopers = (request: Request): Response =>
  downloadPaths.has(new URL(request.url).pathname)
    ? Response.redirect(connectSpigotDownload, 302)
    : new Response(legacyHomepage, { headers: { "content-type": "text/html;charset=UTF-8" } });
