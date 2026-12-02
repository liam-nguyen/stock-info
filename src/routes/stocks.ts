import { Router } from "express";
import { parseFields, projectResultItems } from "../lib/fields";
import { getStockQuotes } from "../services/stockService";

const STOCK_SYMBOL_PATTERN = /^[A-Z0-9.-]{1,10}$/;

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

export const stocksRouter = Router();

stocksRouter.get("/", async (req, res, next) => {
    try {
        const symbols = normalizeSymbols(req.query.symbols);

        if (symbols.length === 0) {
            return res.status(400).json({
                error: "Query parameter 'symbols' is required, e.g. /stocks?symbols=AAPL,MSFT",
            });
        }

        const invalidSymbols = symbols.filter((symbol) => !STOCK_SYMBOL_PATTERN.test(symbol));
        if (invalidSymbols.length > 0) {
            return res.status(400).json({
                error: "Some symbols are invalid.",
                invalidSymbols,
            });
        }

        const results = await getStockQuotes(symbols);

        const fields = parseFields(req.query.fields);
        if (fields.length === 0) {
            return res.status(200).json({
                count: results.length,
                results,
            });
        }

        const { items, missing } = projectResultItems(results, fields);
        const body: { count: number; results: unknown[]; fields_missing?: string[] } = {
            count: items.length,
            results: items,
        };
        if (missing.length > 0) {
            body.fields_missing = missing;
        }
        return res.status(200).json(body);
    } catch (error) {
        return next(error);
    }
});
