import { Router } from "express";
import { parseFields, projectFields } from "../lib/fields";
import { getRates } from "../services/ratesService";

export const ratesRouter = Router();

ratesRouter.get("/", async (req, res, next) => {
  try {
    const result = await getRates();

    const fields = parseFields(req.query.fields);
    if (fields.length === 0 || result.data === undefined) {
      return res.status(200).json(result);
    }

    const { data, missing } = projectFields(result.data, fields);
    const body: Record<string, unknown> = { ...result, data };
    if (missing.length > 0) {
      body.fields_missing = Array.from(new Set(missing)).sort();
    }
    return res.status(200).json(body);
  } catch (error) {
    return next(error);
  }
});
