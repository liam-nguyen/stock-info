import { Router } from "express";
import { getDashboard, getFilings, getSources, getTenK, searchRaw, searchSymbols } from "../research/service";
import { getStore } from "../watch/store";
import { EvalError, evaluateOption, listExpirations } from "../options/evaluate";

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

/** Reports kept for a bookmarked company (empty and `watched: false` when it is not bookmarked). */
researchRouter.get("/:symbol/reports", (req, res) => {
    const symbol = String(req.params.symbol).toUpperCase();
    if (!SYMBOL.test(symbol)) {
        return res.status(400).json({ error: "Invalid symbol." });
    }
    const store = getStore();
    return res.json({ symbol, watched: store.getWatch(symbol) !== null, reports: store.listReports(symbol) });
});

researchRouter.get("/:symbol/reports/:accession", (req, res) => {
    const symbol = String(req.params.symbol).toUpperCase();
    const found = getStore().getReport(String(req.params.accession));
    if (!SYMBOL.test(symbol) || !found || found.meta.symbol !== symbol) {
        return res.status(404).json({ error: "Report not found." });
    }
    const section = typeof req.query.section === "string" ? req.query.section.toUpperCase() : undefined;
    if (!section) {
        return res.json({ ...found.meta });
    }
    const text = found.sections[section];
    if (!text) {
        return res.status(404).json({ error: `Section ${section} not found in this report.` });
    }
    return res.json({ ...found.meta, section, text: text.slice(0, 120_000), truncated: text.length > 120_000 });
});

const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Expirations for a stock's options, and with `?date=` the strikes available that day (feeds the option evaluator's form). */
researchRouter.get("/:symbol/option-expirations", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        const date = typeof req.query.date === "string" && req.query.date ? req.query.date : undefined;
        if (date !== undefined && !DAY_ONLY.test(date)) {
            return res.status(400).json({ error: "date must look like 2027-01-15." });
        }
        return res.json(await listExpirations(symbol, date));
    } catch (error) {
        if (error instanceof EvalError) {
            return res.status(error.status).json({ error: error.message, choices: error.choices });
        }
        return next(error);
    }
});

/** Evaluate one option position: numbers, rule checks and a written read. Education and risk screening, not advice. */
researchRouter.get("/:symbol/option-eval", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        const q = req.query;
        const type = q.type === "put" ? "put" : q.type === "call" || q.type === undefined ? "call" : null;
        const side = q.side === "sell" ? "sell" : q.side === "buy" || q.side === undefined ? "buy" : null;
        const strike = Number(q.strike);
        const qty = q.qty === undefined || q.qty === "" ? 1 : Number(q.qty);
        const expiry = typeof q.expiry === "string" ? q.expiry : "";
        if (!SYMBOL.test(symbol) || type === null || side === null) {
            return res.status(400).json({ error: "Use a valid symbol, type=call|put and side=buy|sell." });
        }
        if (!Number.isFinite(strike) || strike <= 0 || strike > 100000) {
            return res.status(400).json({ error: "strike must be a positive number." });
        }
        if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
            return res.status(400).json({ error: "qty must be a whole number from 1 to 1000 contracts." });
        }
        if (!DAY_ONLY.test(expiry)) {
            return res.status(400).json({ error: "expiry must look like 2027-01-15." });
        }
        return res.json(await evaluateOption({ symbol, type, side, strike, expiry, qty }, { narrate: q.narrate !== "0" }));
    } catch (error) {
        if (error instanceof EvalError) {
            return res.status(error.status).json({ error: error.message, choices: error.choices });
        }
        return next(error);
    }
});
