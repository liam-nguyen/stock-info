import { describe, expect, it } from "vitest";

import { fetchState, installFetch, jsonResponse } from "./helpers/fetchFake";

/**
 * Meta-tests for the harness itself: the suite's "no live network" property is
 * only worth anything if the guard actually fires, so poke it on purpose.
 */
describe("network guard", () => {
  it("blocks an outbound fetch a test did not stub", () => {
    expect(() => fetch("https://query1.finance.yahoo.com/v8/finance/chart/AAPL")).toThrow(
      "Blocked outbound network call in tests",
    );
  });

  it("serves canned responses once a test installs a fake transport", async () => {
    installFetch(() => jsonResponse({ ok: true }));

    const response = await fetch("https://example.invalid/quote");

    expect(await response.json()).toEqual({ ok: true });
    expect(fetchState.calls).toHaveLength(1);
    expect(fetchState.calls[0].url).toBe("https://example.invalid/quote");
  });

  it("restores the guard after a test that stubbed fetch", () => {
    expect(() => fetch("https://api.gold-api.com/price/XAU")).toThrow("Blocked outbound network call in tests");
  });
});
