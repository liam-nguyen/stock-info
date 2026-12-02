import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { createApp } from "../src/app";
import { requestApp } from "./helpers/probe";

const app = createApp();

describe("createApp", () => {
  it("answers the health probe", async () => {
    const { status, body } = await requestApp(app, { url: "/ping" });

    expect(status).toBe(200);
    expect(body).toEqual({ status: "ok" });
  });

  it("sets permissive CORS headers for browser clients", async () => {
    const { headers } = await requestApp(app, { url: "/ping" });

    expect(headers["access-control-allow-origin"]).toBe("*");
    expect(headers["access-control-allow-methods"]).toBe("GET, HEAD, OPTIONS");
  });

  it("answers preflight requests with 204 without running the route", async () => {
    const { status, text } = await requestApp(app, { method: "OPTIONS", url: "/stocks?symbols=AAPL" });

    expect(status).toBe(204);
    expect(text).toBe("");
  });

  it("keeps CORS headers on error responses", async () => {
    const { status, headers } = await requestApp(app, { url: "/stocks" });

    expect(status).toBe(400);
    expect(headers["access-control-allow-origin"]).toBe("*");
  });
});
