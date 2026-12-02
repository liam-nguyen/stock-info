import { Router } from "express";
import {
    getHistory,
    HISTORY_INTERVALS,
    HISTORY_RANGES,
    HistoryInterval,
    HistoryRange,
    isHistoryInterval,
    isHistoryRange,
} from "../services/historyService";

/** Same equity ticker shape as the stocks route. */
const STOCK_SYMBOL_PATTERN = /^[A-Z0-9.-]{1,10}$/;

const DEFAULT_RANGE: HistoryRange = "1y";
const DEFAULT_INTERVAL: HistoryInterval = "1d";

const normalizeSymbols = (rawSymbols: unknown): string[] => {
    if (typeof rawSymbols !== "string" || rawSymbols.trim() === "") {
        return [];
    }

    return Array.from(
        new Set(
            rawSymbols
                .split(",")
                .map((symbol) => symbol.trim().toUpperCase())
                .filter((symbol) => symbol.length > 0),
        ),
    );
};

/** `?range=` / `?interval=`: fallback when absent, null when present but unsupported. */
const parseEnumParam = <T extends string>(
    raw: unknown,
    isAllowed: (value: string) => value is T,
    fallback: T,
): T | null => {
    if (raw === undefined || raw === null || raw === "") {
        return fallback;
    }
    if (typeof raw !== "string") {
        return null;
    }
    const value = raw.trim();
    if (value === "") {
        return fallback;
    }
    return isAllowed(value) ? value : null;
};

export const historyRouter = Router();

historyRouter.get("/", async (req, res, next) => {
    try {
        const symbols = normalizeSymbols(req.query.symbols);

        if (symbols.length === 0) {
            return res.status(400).json({
                error: "Query parameter 'symbols' is required, e.g. /history?symbols=AAPL,MSFT&range=1y&interval=1d",
            });
        }

        const invalidSymbols = symbols.filter((symbol) => !STOCK_SYMBOL_PATTERN.test(symbol));
        if (invalidSymbols.length > 0) {
            return res.status(400).json({
                error: "Some symbols are invalid.",
                invalidSymbols,
            });
        }

        const range = parseEnumParam(req.query.range, isHistoryRange, DEFAULT_RANGE);
        if (range === null) {
            return res.status(400).json({
                error: `Query parameter 'range' must be one of: ${HISTORY_RANGES.join(", ")}.`,
            });
        }

        const interval = parseEnumParam(req.query.interval, isHistoryInterval, DEFAULT_INTERVAL);
        if (interval === null) {
            return res.status(400).json({
                error: `Query parameter 'interval' must be one of: ${HISTORY_INTERVALS.join(", ")}.`,
            });
        }

        const results = await Promise.all(symbols.map((symbol) => getHistory(symbol, range, interval)));

        return res.status(200).json({
            count: results.length,
            results,
        });
    } catch (error) {
        return next(error);
    }
});
