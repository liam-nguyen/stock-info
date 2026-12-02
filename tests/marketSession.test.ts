import { describe, expect, it } from "vitest";

import {
  computeNextRefreshAt,
  isUsEquitiesActiveQuoteRefreshWindow,
  isUsEquitiesRegularSessionOpen,
} from "../src/lib/marketSession";

// 2026-09-16 is a Wednesday (EDT, UTC-4 during Sep 2026).
const wed10amEt = new Date("2026-09-16T14:00:00Z"); // 10:00 ET
const wed9amEt = new Date("2026-09-16T13:00:00Z"); // 09:00 ET
const wed430amEt = new Date("2026-09-16T08:30:00Z"); // 04:30 ET
const wed1610Et = new Date("2026-09-16T20:10:00Z"); // 16:10 ET
const satNoonEt = new Date("2026-09-19T16:00:00Z"); // Sat 12:00 ET
const sunNoonEt = new Date("2026-09-20T16:00:00Z"); // Sun 12:00 ET
const wed9pmEt = new Date("2026-09-17T01:00:00Z"); // Wed 21:00 ET

// Exact boundaries, ET -> UTC (EDT, UTC-4).
const wed929amEt = new Date("2026-09-16T13:29:00Z"); // 09:29 ET
const wed930amEt = new Date("2026-09-16T13:30:00Z"); // 09:30 ET — open
const wed359pmEt = new Date("2026-09-16T19:59:00Z"); // 15:59 ET
const wed4pmEt = new Date("2026-09-16T20:00:00Z"); // 16:00 ET — close
const wed359amEt = new Date("2026-09-16T07:59:00Z"); // 03:59 ET
const wed4amEt = new Date("2026-09-16T08:00:00Z"); // 04:00 ET — extended open
const wed759pmEt = new Date("2026-09-16T23:59:00Z"); // 19:59 ET
const wed8pmEt = new Date("2026-09-17T00:00:00Z"); // 20:00 ET — extended close

describe("isUsEquitiesRegularSessionOpen", () => {
  it("is true mid-session on a weekday", () => {
    expect(isUsEquitiesRegularSessionOpen(wed10amEt)).toBe(true);
  });
  it("is false before the open", () => {
    expect(isUsEquitiesRegularSessionOpen(wed9amEt)).toBe(false);
  });
  it("is false after the close", () => {
    expect(isUsEquitiesRegularSessionOpen(wed1610Et)).toBe(false);
  });
  it("is false on weekends", () => {
    expect(isUsEquitiesRegularSessionOpen(satNoonEt)).toBe(false);
    expect(isUsEquitiesRegularSessionOpen(sunNoonEt)).toBe(false);
  });
  it("opens at exactly 09:30 ET and closes at exactly 16:00 ET", () => {
    expect(isUsEquitiesRegularSessionOpen(wed929amEt)).toBe(false);
    expect(isUsEquitiesRegularSessionOpen(wed930amEt)).toBe(true);
    expect(isUsEquitiesRegularSessionOpen(wed359pmEt)).toBe(true);
    expect(isUsEquitiesRegularSessionOpen(wed4pmEt)).toBe(false);
  });
});

describe("isUsEquitiesActiveQuoteRefreshWindow", () => {
  it("covers extended hours (04:00-20:00 ET) on weekdays", () => {
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed430amEt)).toBe(true);
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed10amEt)).toBe(true);
  });
  it("is false outside the band and on weekends", () => {
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed9pmEt)).toBe(false);
    expect(isUsEquitiesActiveQuoteRefreshWindow(satNoonEt)).toBe(false);
    expect(isUsEquitiesActiveQuoteRefreshWindow(sunNoonEt)).toBe(false);
  });
  it("opens at exactly 04:00 ET and closes at exactly 20:00 ET", () => {
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed359amEt)).toBe(false);
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed4amEt)).toBe(true);
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed759pmEt)).toBe(true);
    expect(isUsEquitiesActiveQuoteRefreshWindow(wed8pmEt)).toBe(false);
  });
});

describe("computeNextRefreshAt", () => {
  it("schedules 3-5 minutes out during the active window", () => {
    const from = wed10amEt.getTime();
    const next = computeNextRefreshAt(from);
    expect(next - from).toBeGreaterThanOrEqual(3 * 60 * 1000);
    expect(next - from).toBeLessThan(5 * 60 * 1000);
  });
  it("schedules to the next window (capped at 72h) when markets are closed", () => {
    const from = satNoonEt.getTime();
    const next = computeNextRefreshAt(from);
    expect(next - from).toBeGreaterThan(0);
    expect(next - from).toBeLessThanOrEqual(72 * 60 * 60 * 1000);
    expect(isUsEquitiesActiveQuoteRefreshWindow(new Date(next))).toBe(true);
  });
  it("lands inside the extended-hours band when starting from a weekday evening", () => {
    const from = wed8pmEt.getTime(); // Wed 20:00 ET — window just closed
    const next = computeNextRefreshAt(from);
    expect(next).toBeGreaterThan(from);
    expect(isUsEquitiesActiveQuoteRefreshWindow(new Date(next))).toBe(true);
    expect(next - from).toBeLessThanOrEqual(72 * 60 * 60 * 1000);
  });
  it("always lands inside the window within 72h, across weekends and the DST change", () => {
    // 2026-09-27 00:00 UTC, then every 48h — spans five weeks including the
    // Nov 1 2026 DST fall-back (EDT -> EST).
    const start = Date.UTC(2026, 8, 27, 0, 0, 0);
    for (let i = 0; i < 18; i += 1) {
      const from = start + i * 48 * 60 * 60 * 1000;
      const next = computeNextRefreshAt(from);
      expect(next).toBeGreaterThan(from);
      expect(next - from).toBeLessThanOrEqual(72 * 60 * 60 * 1000);
      expect(isUsEquitiesActiveQuoteRefreshWindow(new Date(next))).toBe(true);
    }
  });
});
