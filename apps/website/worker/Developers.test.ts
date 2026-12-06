import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { connectSpigotDownload, respondDevelopers } from "./Developers.ts";

describe("developers.minekube.com", () => {
  it("redirects the legacy Connect download path, with or without a trailing slash, to the Spigot jar", () => {
    for (const path of ["/connect/download", "/connect/download/"]) {
      const response = respondDevelopers(new Request(`https://developers.minekube.com${path}`));
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(connectSpigotDownload);
    }
  });

  it("keeps the archived host's catch-all page for every other path", () =>
    Effect.runPromise(Effect.gen(function* () {
      const response = respondDevelopers(new Request("https://developers.minekube.com/guide/"));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      const body = yield* Effect.promise(() => response.text());
      expect(body).toBe(`<!DOCTYPE html><meta http-equiv="Refresh" content="0; url='https://minekube.com'" />`);
    })));
});
