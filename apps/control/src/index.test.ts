import { expect, test } from "bun:test";
import worker from "./index";

test("reports the Worker process is up", async () => {
  const response = await worker.fetch(new Request("https://control.example/healthz"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ service: "control", status: "ok" });
});

test("rejects unsupported routes and health check methods", async () => {
  const method = await worker.fetch(new Request("https://control.example/healthz", { method: "POST" }));
  expect(method.status).toBe(405);
  expect(method.headers.get("Allow")).toBe("GET");
  expect((await worker.fetch(new Request("https://control.example/join"))).status).toBe(404);
});
