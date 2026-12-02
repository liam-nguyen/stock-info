import { Router } from "express";
import { parseFields, projectResultItems } from "../lib/fields";
import { getBullionQuotes } from "../services/bullionService";

const BULLION_SYMBOL_PATTERN = /^X(AU|AG)$/;

const normalizeSymbols = (rawSymbols: unknown): string[] => {
  if (typeof rawSymbols !== "string" || rawSymbols.trim() === "") return [];
  return Array.from(
    new Set(
      rawSymbols
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s.length > 0),
    ),
  );
};

export const bullionsRouter = Router();

bullionsRouter.get("/", async (req, res, next) => {
  try {
    const symbols = normalizeSymbols(req.query.symbols);

    if (symbols.length > 0) {
      const invalidSymbols = symbols.filter((s) => !BULLION_SYMBOL_PATTERN.test(s));
      if (invalidSymbols.length > 0) {
        return res.status(400).json({
          error: "Some symbols are invalid. Supported: XAU (gold), XAG (silver)",
          invalidSymbols,
        });
      }
    }

    // Default: return both gold and silver
    const results = await getBullionQuotes(symbols.length > 0 ? symbols : ["XAU", "XAG"]);

    const fields = parseFields(req.query.fields);
    if (fields.length === 0) {
      return res.status(200).json({ count: results.length, results });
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
