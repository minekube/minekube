import { Effect } from "effect";

const handleRequest = Effect.fn("control.request")((request: Request) =>
  Effect.sync(() => {
    if (new URL(request.url).pathname !== "/healthz") {
      return new Response(null, { status: 404 });
    }

    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }

    return Response.json({ service: "control", status: "ok" });
  }),
);

export default {
  fetch(request) {
    return Effect.runPromise(handleRequest(request));
  },
} satisfies ExportedHandler;
