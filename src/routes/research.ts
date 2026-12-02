import { Router } from "express";
import { getDashboard, getFilings, getSources, getTenK, searchRaw, searchSymbols } from "../research/service";

const SYMBOL = /^[A-Z0-9.-]{1,10}$/;

export const researchRouter = Router();

researchRouter.get("/search", async (req, res, next) => {
    try {
        const q = String(req.query.q ?? "").trim();
        if (q.length < 1) {
            return res.status(400).json({ error: "Query parameter 'q' is required." });
        }
        return res.json({ q, results: await searchSymbols(q) });
    } catch (error) {
        return next(error);
    }
});

researchRouter.get("/:symbol", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        const dashboard = await getDashboard(symbol);
        if (dashboard.sections.length === 0) {
            return res.status(404).json({ error: `No data found for ${symbol}.`, sources: dashboard.sources });
        }
        return res.json(dashboard);
    } catch (error) {
        return next(error);
    }
});

researchRouter.get("/:symbol/sources", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        return res.json({ symbol, sources: await getSources(symbol) });
    } catch (error) {
        return next(error);
    }
});

researchRouter.get("/:symbol/raw", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        const limit = Number(req.query.limit);
        return res.json(
            await searchRaw(symbol, {
                q: typeof req.query.q === "string" ? req.query.q : undefined,
                source: typeof req.query.source === "string" && req.query.source ? req.query.source : undefined,
                limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
            }),
        );
    } catch (error) {
        return next(error);
    }
});

researchRouter.get("/:symbol/filings", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        return res.json(await getFilings(symbol));
    } catch (error) {
        return next(error);
    }
});

researchRouter.get("/:symbol/10k", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        return res.json(await getTenK(symbol, typeof req.query.section === "string" ? req.query.section : undefined));
    } catch (error) {
        return next(error);
    }
});
