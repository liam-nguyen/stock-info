import compression from "compression";
import express from "express";
import { earningsRouter } from "./routes/earnings";
import { historyRouter } from "./routes/history";
import { optionsRouter } from "./routes/options";
import { stocksRouter } from "./routes/stocks";
import { bullionsRouter } from "./routes/bullions";
import { ratesRouter } from "./routes/rates";
import { researchRouter } from "./routes/research";
import { watchlistRouter } from "./routes/watchlist";
import { openApiSpec } from "./research/openapi";

export const createApp = () => {
    const app = express();

    app.use(compression({ threshold: 500 }));

    // Browser clients (Prosper) call stock-api directly; allow cross-origin GET.
    app.use((req, res, next) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        if (req.method === "OPTIONS") {
            res.sendStatus(204);
            return;
        }
        next();
    });

    app.use(express.json());

    app.get("/ping", (_req, res) => {
        res.status(200).json({ status: "ok" });
    });

    /** graph-api reads this to turn the routes into fields (see research/openapi.ts). */
    app.get("/openapi.json", (_req, res) => {
        res.json(openApiSpec);
    });

    app.use("/stocks", stocksRouter);
    app.use("/research", researchRouter);
    app.use("/watchlist", watchlistRouter);
    app.use("/options", optionsRouter);
    app.use("/bullions", bullionsRouter);
    app.use("/rates", ratesRouter);
    app.use("/earnings", earningsRouter);
    app.use("/history", historyRouter);

    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        console.error(err);
        res.status(500).json({ error: "Internal server error" });
    });

    return app;
};
