import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import {
  AbsolutePath,
  Location,
  OpenCode,
  Session,
} from "@opencode/client/effect";
import { Service } from "@opencode/client/effect/service";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const token = process.env.MINEKUBE_OPENCODE_CHAT_TOKEN;
if (!token || !/^[!-~]{32,}$/.test(token)) {
  throw new Error(
    "Set MINEKUBE_OPENCODE_CHAT_TOKEN to a random secret of at least 32 characters.",
  );
}
const authorization = Buffer.from(`Bearer ${token}`);
const chatPath =
  /^\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const port = Number(process.env.MINEKUBE_OPENCODE_CHAT_PORT ?? 8799);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid chat bridge port.");

const location = Location.Ref.make({
  directory: AbsolutePath.make(
    resolve(process.env.MINEKUBE_OPENCODE_CHAT_DIRECTORY ?? process.cwd()),
  ),
});

const openCode = await Effect.runPromise(
  Effect.gen(function* () {
    const endpoint = yield* Service.discover();
    if (!endpoint)
      return yield* Effect.fail(
        new Error("Start the local OpenCode background service first."),
      );
    const http = yield* HttpClient.HttpClient;
    const headers = endpoint.auth
      ? (Service.headers({ ...endpoint, auth: endpoint.auth }) ?? {})
      : {};
    return yield* OpenCode.make({ baseUrl: endpoint.url }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.mapRequest(http, HttpClientRequest.setHeaders(headers)),
      ),
    );
  }).pipe(Effect.provide([FetchHttpClient.layer, NodeFileSystem.layer])),
);

function reply(sessionID: Session.ID, text: string) {
  return Effect.gen(function* () {
    const session = yield* openCode.session.create({
      id: sessionID,
      title: "Minecraft chat",
      location,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    const rule = session.permissions?.[0];
    if (
      session.permissions?.length !== 1 ||
      rule?.action !== "*" ||
      rule.resource !== "*" ||
      rule.effect !== "deny"
    )
      return "OpenCode chat permissions changed. Leave and enter again to start a new session.";

    const prompt = yield* openCode.session.prompt({ sessionID, text });
    yield* openCode.experimental.session.wait({ sessionID });
    const history = yield* openCode.message.list({
      sessionID,
      order: "desc",
      limit: 16,
    });
    const start = history.data.findIndex((message) => message.id === prompt.id);
    if (start < 0) return "No reply arrived for this message.";
    const answer = history.data
      .slice(0, start)
      .find((message) => message.type === "assistant");
    if (answer?.finish === "error") {
      if (answer.error?.type === "provider.free-limit")
        return "OpenCode's free model limit is reached. Choose another model in OpenCode.";
      return "The OpenCode model could not answer. Check the Minecraft chat session in OpenCode.";
    }
    const textParts = answer?.content.flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    const response = textParts?.join("\n").trim();
    if (!response)
      return "OpenCode returned no chat reply. Check the Minecraft chat session in OpenCode.";
    return response.length > 1500 ? `${response.slice(0, 1500)}…` : response;
  }).pipe(
    Effect.timeout("45 seconds"),
    Effect.onError(() =>
      openCode.session
        .interrupt({ sessionID })
        .pipe(Effect.timeout("3 seconds"), Effect.ignore),
    ),
  );
}

const turns = new Map<string, AbortController>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  maxRequestBodySize: 2048,
  async fetch(request, server) {
    const header = Buffer.from(request.headers.get("authorization") ?? "");
    if (
      header.length !== authorization.length ||
      !timingSafeEqual(header, authorization)
    ) {
      return new Response("Unauthorized", { status: 401 });
    }
    const id = chatPath.exec(new URL(request.url).pathname)?.[1];
    if (!id) return new Response("Unknown route", { status: 404 });
    if (request.method === "DELETE") {
      turns.get(id)?.abort();
      return new Response(null, { status: 204 });
    }
    if (request.method !== "POST")
      return new Response("Method not allowed", { status: 405 });
    const text = (await request.text()).trim();
    if (!text || text.length > 512)
      return new Response("Send 1 to 512 characters.", { status: 422 });
    if (turns.has(id))
      return new Response("OpenCode is still replying.", { status: 409 });

    server.timeout(request, 55);
    const turn = new AbortController();
    turns.set(id, turn);
    return Effect.runPromise(
      reply(
        Session.ID.make(`ses_minekube_${id.replaceAll("-", "")}`),
        text,
      ).pipe(
        Effect.map((answer) => new Response(answer)),
        Effect.catch((error) =>
          Effect.logWarning(`Minecraft chat turn failed (${error._tag}).`).pipe(
            Effect.as(
              new Response(
                "OpenCode could not answer. Check the local bridge and try again.",
                { status: 503 },
              ),
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => turns.delete(id))),
      ),
      { signal: AbortSignal.any([request.signal, turn.signal]) },
    ).catch(
      () =>
        new Response("OpenCode could not answer. Try again.", { status: 503 }),
    );
  },
});
console.log(`OpenCode chat bridge listening on ${server.url}`);
