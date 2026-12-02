/** Black-Scholes pricing, Greeks and implied volatility, and the realised volatility of a price series. Pure functions. */
export type OptionType = "call" | "put";

const SQRT_2PI = Math.sqrt(2 * Math.PI);

export const normPdf = (x: number): number => Math.exp(-0.5 * x * x) / SQRT_2PI;

/** Standard normal CDF (Abramowitz-Stegun 7.1.26, error under 1e-7). */
export function normCdf(x: number): number {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    const tail = normPdf(x) * poly;
    return x >= 0 ? 1 - tail : tail;
}

export interface Priced {
    price: number;
    delta: number;
    gamma: number;
    /** Dollars per share lost per calendar day if nothing else moves. */
    thetaPerDay: number;
    /** Dollars per share gained for one volatility point (1%). */
    vegaPer1Pct: number;
    d1: number;
    d2: number;
}

/** `T` in years, `sigma` and `r` as fractions, `q` the continuous dividend yield. */
export function price(type: OptionType, S: number, K: number, T: number, r: number, sigma: number, q = 0): Priced {
    if (T <= 0 || sigma <= 0) {
        const intrinsic = type === "call" ? Math.max(S - K, 0) : Math.max(K - S, 0);
        return { price: intrinsic, delta: type === "call" ? (S > K ? 1 : 0) : S < K ? -1 : 0, gamma: 0, thetaPerDay: 0, vegaPer1Pct: 0, d1: 0, d2: 0 };
    }
    const sq = sigma * Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / sq;
    const d2 = d1 - sq;
    const dfR = Math.exp(-r * T);
    const dfQ = Math.exp(-q * T);
    const call = S * dfQ * normCdf(d1) - K * dfR * normCdf(d2);
    const value = type === "call" ? call : call - S * dfQ + K * dfR; // put-call parity
    const decay = -(S * dfQ * normPdf(d1) * sigma) / (2 * Math.sqrt(T));
    const theta = type === "call" ? decay - r * K * dfR * normCdf(d2) + q * S * dfQ * normCdf(d1) : decay + r * K * dfR * normCdf(-d2) - q * S * dfQ * normCdf(-d1);
    return {
        price: value,
        delta: type === "call" ? dfQ * normCdf(d1) : dfQ * (normCdf(d1) - 1),
        gamma: (dfQ * normPdf(d1)) / (S * sq),
        thetaPerDay: theta / 365,
        vegaPer1Pct: (S * dfQ * normPdf(d1) * Math.sqrt(T)) / 100,
        d1,
        d2,
    };
}

/** The volatility that makes the model price equal `target` (bisection), or null when the price is outside what any volatility can give. */
export function impliedVol(type: OptionType, target: number, S: number, K: number, T: number, r: number, q = 0): number | null {
    if (T <= 0 || target <= 0) {
        return null;
    }
    let lo = 0.01;
    let hi = 5;
    if (target < price(type, S, K, T, r, lo, q).price - 1e-9 || target > price(type, S, K, T, r, hi, q).price + 1e-9) {
        return null;
    }
    for (let i = 0; i < 80; i++) {
        const mid = (lo + hi) / 2;
        if (price(type, S, K, T, r, mid, q).price < target) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return (lo + hi) / 2;
}

/** Probability the stock finishes above `X` at expiry under the same lognormal model (risk-neutral drift). */
export function probAbove(S: number, X: number, T: number, r: number, sigma: number, q = 0): number {
    if (T <= 0 || sigma <= 0) {
        return S > X ? 1 : 0;
    }
    const sq = sigma * Math.sqrt(T);
    return normCdf((Math.log(S / X) + (r - q - 0.5 * sigma * sigma) * T) / sq);
}

/** Annualised volatility (252 days) from the last `window` daily log returns of a closing-price series; null if too short. */
export function realisedVol(closes: number[], window: number): number | null {
    const prices = closes.filter((c) => Number.isFinite(c) && c > 0);
    const returns: number[] = [];
    for (let i = 1; i < prices.length; i++) {
        returns.push(Math.log(prices[i] / prices[i - 1]));
    }
    const slice = returns.slice(-window);
    if (slice.length < Math.min(window, 20)) {
        return null;
    }
    const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
    const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / (slice.length - 1);
    return Math.sqrt(variance) * Math.sqrt(252);
}
