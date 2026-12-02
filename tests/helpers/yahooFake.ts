/**
 * Fake `yahoo-finance2` module: records calls and serves canned per-method
 * results/errors, so no test can reach Yahoo (or any network).
 *
 * Test files register it with:
 *   vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));
 *
 * The default export is the class the service instantiates; behaviour is
 * controlled through `yahooState` (same module instance the tests import).
 */

export type YahooMethod =
  | "quote"
  | "insights"
  | "quoteSummary"
  | "search"
  | "recommendationsBySymbol"
  | "fundamentalsTimeSeries"
  | "options"
  | "chart";

export interface YahooCall {
  method: YahooMethod;
  args: unknown[];
}

/** A stored result can be a literal value or a function of the call args (per-symbol behaviour). */
type YahooResult = unknown | ((...args: unknown[]) => unknown);

export const yahooState = {
  calls: [] as YahooCall[],
  results: new Map<YahooMethod, YahooResult>(),
  errors: new Map<YahooMethod, unknown>(),
  reset(): void {
    this.calls = [];
    this.results.clear();
    this.errors.clear();
  },
  setResult(method: YahooMethod, value: YahooResult): void {
    this.results.set(method, value);
  },
  setError(method: YahooMethod, error: unknown): void {
    this.errors.set(method, error);
  },
  callsFor(method: YahooMethod): YahooCall[] {
    return this.calls.filter((call) => call.method === method);
  },
  lastCall(method: YahooMethod): YahooCall | undefined {
    return this.callsFor(method).pop();
  },
};

async function invoke(method: YahooMethod, args: unknown[]): Promise<unknown> {
  yahooState.calls.push({ method, args });
  if (yahooState.errors.has(method)) {
    throw yahooState.errors.get(method);
  }
  if (yahooState.results.has(method)) {
    const result = yahooState.results.get(method);
    return typeof result === "function" ? (result as (...callArgs: unknown[]) => unknown)(...args) : result;
  }
  return { stub: method };
}

export default class FakeYahooFinance {
  quote(...args: unknown[]): Promise<unknown> {
    return invoke("quote", args);
  }

  insights(...args: unknown[]): Promise<unknown> {
    return invoke("insights", args);
  }

  quoteSummary(...args: unknown[]): Promise<unknown> {
    return invoke("quoteSummary", args);
  }

  search(...args: unknown[]): Promise<unknown> {
    return invoke("search", args);
  }

  recommendationsBySymbol(...args: unknown[]): Promise<unknown> {
    return invoke("recommendationsBySymbol", args);
  }

  fundamentalsTimeSeries(...args: unknown[]): Promise<unknown> {
    return invoke("fundamentalsTimeSeries", args);
  }

  options(...args: unknown[]): Promise<unknown> {
    return invoke("options", args);
  }

  chart(...args: unknown[]): Promise<unknown> {
    return invoke("chart", args);
  }
}
