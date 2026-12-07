/**
 * Which Minekube API a command uses: the order of what names one, and the names `--api` and MINEKUBE_API take.
 */
import { describe, expect, test } from "bun:test";
import { Option, Result } from "effect";
import { apiUrl, choose, resolve, unreachable } from "./apis.ts";

const none = Option.none<string>();
const some = Option.some<string>;

describe("choose", () => {
  test("the flag, then MINEKUBE_API, then the project's api, then the build's default", () => {
    const all = { flag: some("staging"), env: some("local"), project: some("https://api.example.com"), build: some("https://api.minekube.com") };
    expect(choose(all)).toEqual({ text: "staging", source: "--api" });
    expect(choose({ ...all, flag: none })).toEqual({ text: "local", source: "MINEKUBE_API" });
    expect(choose({ ...all, flag: none, env: none })).toEqual({ text: "https://api.example.com", source: "vite.config.ts" });
    expect(choose({ ...all, flag: none, env: none, project: none })).toEqual({ text: "https://api.minekube.com", source: "this build" });
  });

  test("the local API when nothing names one, as in a checkout", () => {
    expect(choose({ flag: none, env: none, project: none, build: none })).toEqual({ text: "local", source: "local" });
  });

  test("an empty value names nothing", () => {
    expect(choose({ flag: none, env: some(" "), project: none, build: some("https://api.minekube.com") }).source).toBe("this build");
  });
});

describe("resolve", () => {
  const named = { staging: "https://api.staging.minekube.com", prod: "https://api.minekube.com", minekube: "https://api.minekube.com" };
  const local = "http://localhost:4876";

  test("local is this dev slot's local API", () => {
    expect(resolve({ text: "local", named, local })).toEqual(Result.succeed(local));
  });

  test("the names the build knows, in any case", () => {
    expect(resolve({ text: "staging", named, local })).toEqual(Result.succeed("https://api.staging.minekube.com"));
    expect(resolve({ text: "Prod", named, local })).toEqual(Result.succeed("https://api.minekube.com"));
  });

  test("a URL as it is, without a trailing slash", () => {
    expect(resolve({ text: "https://api.example.com/", named, local })).toEqual(Result.succeed("https://api.example.com"));
    expect(resolve({ text: "http://127.0.0.1:4776", named: {}, local })).toEqual(Result.succeed("http://127.0.0.1:4776"));
  });

  test("anything else, with the names there are", () => {
    expect(resolve({ text: "staging", named: {}, local })).toEqual(Result.fail("staging names no Minekube API: give local, or a URL such as https://api.example.com"));
    expect(resolve({ text: "ftp://x", named, local })).toEqual(Result.fail("ftp://x names no Minekube API: give local, staging, prod, minekube, or a URL such as https://api.example.com"));
  });
});

describe("apiUrl", () => {
  test("an http(s) URL as mk keeps it, as a release's manifest stores it too, so sessions match", () => {
    expect(apiUrl(" https://api.example.com/ ")).toEqual(Option.some("https://api.example.com"));
    expect(apiUrl("https://api.example.com/v1?a=b")).toEqual(Option.some("https://api.example.com/v1?a=b"));
  });

  test("nothing else", () => {
    for (const text of ["local", "", "ftp://x", "api.example.com"]) expect({ text, url: apiUrl(text) }).toEqual({ text, url: Option.none() });
  });
});

describe("unreachable", () => {
  test("the local API: how to start it", () => {
    expect(unreachable("http://localhost:4776/account/me")).toBe("No local Minekube API runs at http://localhost:4776. Start it with mk dev or mk api.");
  });

  test("another one: check it", () => {
    expect(unreachable("https://api.example.com/account/me")).toBe("Can't reach the Minekube API at https://api.example.com. Check the URL and your connection.");
  });
});
