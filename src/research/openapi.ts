/**
 * The routes graph-api turns into fields (its scripts/gen_ops.py reads /openapi.json from every API). Hand-written because
 * this service has no framework that generates one; tests/openapi.test.ts fails when a router path is missing here.
 */
type Param = { name: string; in: "path" | "query"; required?: boolean; type?: "string" | "integer" | "number" };

const op = (method: "get" | "put" | "delete" | "post", summary: string, params: Param[]) => ({
    [method]: {
        summary,
        parameters: params.map((p) => ({ name: p.name, in: p.in, required: p.in === "path" || Boolean(p.required), schema: { type: p.type ?? "string" } })),
        responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
    },
});

const get = (summary: string, params: Param[]) => op("get", summary, params);

const symbol: Param = { name: "symbol", in: "path" };

export const openApiSpec = {
    openapi: "3.1.0",
    info: { title: "stock-api", version: "2.0.0" },
    paths: {
        "/stocks": get("Quotes", [{ name: "symbols", in: "query", required: true }, { name: "fields", in: "query" }]),
        "/history": get("Price history", [{ name: "symbols", in: "query", required: true }, { name: "range", in: "query" }, { name: "interval", in: "query" }]),
        "/earnings": get("Earnings", [{ name: "symbols", in: "query", required: true }]),
        "/research/search": get("Research search", [{ name: "q", in: "query", required: true }]),
        "/research/{symbol}": get("Research dashboard", [symbol]),
        "/research/{symbol}/sources": get("Research sources", [symbol]),
        "/research/{symbol}/raw": get("Research raw", [symbol, { name: "q", in: "query" }, { name: "source", in: "query" }, { name: "limit", in: "query", type: "integer" }]),
        "/research/{symbol}/filings": get("Research filings", [symbol]),
        "/research/{symbol}/10k": get("Research annual report", [symbol, { name: "section", in: "query" }]),
        "/research/{symbol}/reports": get("Research kept reports", [symbol]),
        "/research/{symbol}/reports/{accession}": get("Research kept report", [symbol, { name: "accession", in: "path" }, { name: "section", in: "query" }]),
        "/research/{symbol}/option-expirations": get("Research option expirations", [symbol, { name: "date", in: "query" }]),
        "/research/{symbol}/option-eval": get("Research option eval", [symbol, { name: "type", in: "query" }, { name: "side", in: "query" }, { name: "strike", in: "query", required: true, type: "number" }, { name: "expiry", in: "query", required: true }, { name: "qty", in: "query", type: "integer" }, { name: "narrate", in: "query" }]),
        "/watchlist": get("Watchlist", []),
        "/watchlist/events": get("Watchlist events", [{ name: "limit", in: "query", type: "integer" }, { name: "symbol", in: "query" }]),
        "/watchlist/{symbol}": { ...op("put", "Watchlist add", [symbol]), ...op("delete", "Watchlist remove", [symbol]) },
        "/watchlist/{symbol}/refresh": op("post", "Watchlist refresh", [symbol]),
        "/watchlist/{symbol}/snapshots": get("Watchlist snapshots", [symbol, { name: "days", in: "query", type: "integer" }]),
    },
};
