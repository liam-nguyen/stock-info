# stock-api

Stock quote API using `yahoo-finance2@3.14.0` with Redis caching and staggered refresh.

## Features

- `GET /stocks?symbols=AAPL,MSFT` endpoint for batched symbol queries.
- `GET /earnings?symbols=AAPL,MSFT` endpoint for earnings dates, recent quarters and forward estimates.
- `GET /history?symbols=AAPL,MSFT&range=1y&interval=1d` endpoint for OHLCV price bars.
- Yahoo integration is encapsulated in `src/services/YahooFinanceService.ts`, and the route consumes the stock service flow.
- Per symbol, `data` includes:
  - `quote`
  - `insights`
  - `quoteSummary` (`modules: "all"`)
  - `recommendationsBySymbol`
  - `fundamentalsTimeSeries` (`module: "financials"`, `type: "quarterly"`, `period1: now - 1 year`)
- Redis cache key format: `stock-api:stock:<SYMBOL>`.
- Redis TTL is fixed at 1 day (`86400s`).
- Refresh policy per cached symbol:
    - Before refresh time: return cached.
    - At/after refresh time: attempt refetch.
    - Refetch success: replace cached value.
    - Refetch failure: return stale cached value (`stale_on_error`).
- Refresh time uses jitter: `nextRefreshAt = fetchedAt + 1h + random(0..15m)`.

## Configuration

Environment variables (defaults included):

- `PORT=3000`
- `REDIS_PORT=6379`
- `CACHE_TTL_SECONDS=86400`
- `REFRESH_BASE_MS=3600000`
- `REFRESH_JITTER_MAX_MS=900000`

## Run

```bash
npm install
npm run dev
```

The app auto-loads `.env` on startup (`dotenv/config` in `src/server.ts`), so local testing can use values from `.env` without exporting variables manually.

Build and run production:

```bash
npm run build
npm start
```

## Example request

```bash
curl "http://localhost:3000/stocks?symbols=AAPL,MSFT"
```

Example response shape (trimmed):

```json
{
  "count": 1,
  "results": [
    {
      "symbol": "AAPL",
      "status": "fresh",
      "fetchedAt": 1710000000000,
      "nextRefreshAt": 1710004500000,
      "data": {
        "quote": {},
        "insights": {},
        "quoteSummary": {},
        "recommendationsBySymbol": [],
        "fundamentalsTimeSeries": []
      }
    }
  ]
}
```

## Field selection (`?fields=`)

Return only the parts you need: pass `fields` as a comma-separated list of dotted paths,
resolved against each result's `data` object. Projected values keep the same nesting as the
full payload. Metadata (`symbol`, `status`, `fetchedAt`, `nextRefreshAt`) is always included.

Supported on **`GET /stocks`**, **`GET /bullions`**, and **`GET /rates`** (same semantics).

```bash
curl "http://localhost:3000/stocks?symbols=SPY,QQQ&fields=quote.regularMarketPrice,quote.regularMarketChangePercent"
```

- Omit `fields` for the full payload (default, unchanged).
- `fields=quote` returns the whole `quote` subtree.
- Paths that don't exist in a result are omitted and collected once in the top-level
  `fields_missing` array (sorted, union across all results), so callers can detect typos
  without a second request. Example: `"fields_missing": ["quote.volume"]` (the real field is
  `quote.regularMarketVolume`).
- `/rates` returns a single object (not `count`/`results`); its `fields` selects subtrees of
  `data`, e.g. `fields=date,treasury`. Array element indexing is not supported.
- Not supported on `/earnings` or `/history`.

## Earnings (`GET /earnings`)

Upcoming report dates, the last reported quarters and forward consensus — fetched directly with
`quoteSummary` (`calendarEvents`, `earnings`, `earningsHistory`, `earningsTrend` modules).

```bash
curl "http://localhost:3000/earnings?symbols=META,AAPL"
```

Per-symbol result fields (success rows):

- `earningsDate`: array of ISO strings — the next/upcoming report date(s).
- `isEarningsDateEstimate`: boolean — true when Yahoo flags the date as an estimate.
- `earningsHistory`: the last up to 4 reported quarters, oldest first. Each entry: `quarter`
  (label derived from the fiscal quarter end, e.g. `"Q2 2026"`), `epsActual`, `epsEstimate`,
  `surprisePercent` (Yahoo convention: a fraction — `-0.1442` is −14.42%).
- `earningsTrend`: forward consensus periods (`"0q"`, `"+1q"`, `"0y"`, `"+1y"`). Each entry:
  `period`, `growth` (fraction), `avg` (consensus EPS estimate).

```json
{
  "count": 1,
  "results": [
    {
      "symbol": "META",
      "status": "fresh",
      "fetchedAt": 1790560800000,
      "nextRefreshAt": 1790562600000,
      "earningsDate": ["2026-10-28T20:00:00.000Z"],
      "isEarningsDateEstimate": true,
      "earningsHistory": [
        { "quarter": "Q2 2026", "epsActual": 6.18, "epsEstimate": 7.22143, "surprisePercent": -0.1442 }
      ],
      "earningsTrend": [
        { "period": "0q", "growth": -0.0706, "avg": 6.40361 },
        { "period": "+1q", "growth": -0.0614, "avg": 8.2675 }
      ]
    }
  ]
}
```

When Yahoo has no calendar date at all, the route derives an estimated next report date from the
last known report date (or last quarter end + typical reporting lag) and sets
`isEarningsDateEstimate: true` — the response shape never changes. Fetch failures (e.g. ETFs,
unknown tickers) are reported per symbol with `status: "error"` and no payload fields, same as `/stocks`.

- Redis cache key: `stock-api:earnings:<SYMBOL>`, TTL 1 day (`CACHE_TTL_SECONDS`).
- Refresh/stale policy identical to `/stocks` (`nextRefreshAt`, `stale_on_error`).

## History (`GET /history`)

OHLCV bars via the yahoo-finance2 `chart` module.

```bash
curl "http://localhost:3000/history?symbols=META&range=1y&interval=1d"
```

- `range`: `1mo`, `3mo`, `6mo`, `1y`, `2y`, `5y`, `max` (default `1y`).
- `interval`: `1d`, `1wk`, `1mo` (default `1d`).
- Unsupported values are rejected with HTTP 400 and a JSON `error` message.

Per-symbol result: `history` is an array of bars, oldest → newest, each with `date` (ISO string),
`open`, `high`, `low`, `close`, `volume` — values are `null` when Yahoo has no print for the bar.

```json
{
  "count": 1,
  "results": [
    {
      "symbol": "META",
      "status": "fresh",
      "fetchedAt": 1790560800000,
      "nextRefreshAt": 1790562600000,
      "history": [
        {
          "date": "2025-09-29T13:30:00.000Z",
          "open": 748.719970703125,
          "high": 750.780029296875,
          "low": 739.1500244140625,
          "close": 743.4000244140625,
          "volume": 9246800
        }
      ]
    }
  ]
}
```

- Redis cache key: `stock-api:history:<SYMBOL>:<range>:<interval>`, TTL 1 day (`CACHE_TTL_SECONDS`).
- Refresh/stale policy identical to `/stocks`.

Both endpoints apply the same symbol-proxy handling as `/stocks`: proxied tickers fetch their
liquid underlying, price fields are scaled by the proxy ratio and the row carries `proxyBy`.

## Docker (API only)

This project does not start Redis in compose. It connects to your already-running Redis container/instance using the `.env` values.

Default host mapping:

- Container listens on `3000`
- Host publishes on `38081` (configurable via `HOST_PORT`)

Run with docker compose:

```bash
docker compose up --build -d
curl "http://localhost:38081/health"
```

Override host port:

```bash
HOST_PORT=49123 docker compose up --build -d
```

If Redis is running in another container, make sure `REDIS_HOST` resolves from the API container (for example, host IP like `192.168.10.10`, `host.docker.internal`, or a shared Docker network hostname).

## Reference

- [yahoo-finance2 v3.14.0 release](https://github.com/gadicc/yahoo-finance2/releases/tag/v3.14.0)

## Research (multi-source company information)

`/research/*` collects what several sources say about one company, keeps each source's facts apart, and builds a curated dashboard from them. It powers **stock.wiz-ai.cc**.

| Route | What it returns |
|---|---|
| `GET /research/search?q=` | tickers for a name or ticker (Yahoo search) |
| `GET /research/{symbol}` | the curated dashboard: sections of items, each with the chosen value, its source and period, whether sources `agree`/`differ`/are `single`, and the other sources' values. `404` when no source knows the symbol. |
| `GET /research/{symbol}/sources` | every source's facts, side by side, nothing merged (stale cache is marked `stale`) |
| `GET /research/{symbol}/raw?q=&source=&limit=` | the raw view: all facts matching the text (every source's row stays), plus matching passages from the latest 10-K with their Item |
| `GET /research/{symbol}/filings` | recent 10-K, 10-Q, 8-K and similar from SEC EDGAR, with document links |
| `GET /research/{symbol}/10k[?section=1A]` | the latest annual report's Items (sizes), or one Item's text |
| `GET /openapi.json` | the routes above plus `/stocks`, `/history`, `/earnings`; graph-api's `scripts/gen_ops.py` reads it (domain `stock`) |

**Sources** (`src/research/providers/`): `yahoo` (quote summary: market data, valuation, TTM figures, profile, analysts), `sec` (EDGAR XBRL company facts for the latest filed year, plus filings and 10-K text), `finnhub` (only when `FINNHUB_API_KEY` is set; reported as `skipped` otherwise). Add a source by writing a `Provider` and listing it in `src/research/service.ts`.

**How the dashboard picks one number** (`src/research/curate.ts`, the rule is written at its top): market data Yahoo first then Finnhub; filed numbers SEC first (audited, as reported), Yahoo/Finnhub only fill gaps and their figures are separate fields (`revenue_fy` vs `revenue_ttm`) because they cover different periods; the legal name and profile follow Yahoo for display. When two sources report the same field and differ by more than the field's tolerance, the order still decides, the item is marked `differs` and the others are listed. The raw view never merges.

**Caching**: per source and symbol in Redis (`stock-api:research:<version>:<kind>:<SYMBOL>`; the version in `service.ts` is bumped whenever provider facts change), fresh for 1 hour (`RESEARCH_FACTS_TTL_SECONDS`), 10-K text for 7 days (`RESEARCH_FILING_TTL_SECONDS`); a failed refresh serves the last good value marked `stale` (stale beats empty). One source failing never fails the others.

**Config**: `FINNHUB_API_KEY` (optional), `SEC_USER_AGENT` (SEC asks automated clients to declare a contact; the default generic name works today, set `"Name contact@example.com"` if SEC starts refusing filing documents).

Tests: `tests/research.test.ts` (curation rules, per-source parsing with fixtures, SEC company facts, 10-K splitting and search, routes, stale serving, 404, the OpenAPI list).

## Watchlist (bookmarks, kept reports, scheduled refresh)

`PUT /watchlist/{symbol}` bookmarks a company; from then on stock-api keeps its data fresh by itself (an in-process scheduler ticks every minute, `SCHEDULER_TICK_MS`; state is in SQLite at `STOCK_DB_PATH`, default `/data/stock.db`, mounted from `~/homelab-data/stock-api`).

| Route | |
|---|---|
| `GET /watchlist` | bookmarks with the latest key numbers and verdict tones, the schedule (last, next and the rule for each kind of data), next earnings, last error, and what reports are kept |
| `PUT /watchlist/{symbol}` / `DELETE` | bookmark (starts the first pass in the background; 404 if no source knows the symbol) / stop watching (kept reports stay) |
| `POST /watchlist/{symbol}/refresh` | run facts and filings now |
| `GET /watchlist/events?limit=&symbol=` | the change feed: new filings, problems, "kept N reports" |
| `GET /watchlist/{symbol}/snapshots?days=` | history of the key numbers (one row per fetch, kept 400 days) |
| `GET /research/{symbol}/reports` / `/reports/{accession}?section=` | the kept reports (outline per report) and one section's text |

**When each kind of data is fetched** (`src/watch/policy.ts`, pure functions of the clock): quotes and valuation every 15 minutes while the US market is open plus once at 16:10 ET, then nothing until the next open (holidays are not modelled); company facts (Yahoo fundamentals and analysts, SEC filed numbers) once on weekday mornings; SEC filings every 6 hours, tightening to every 30 minutes (06:00-22:00 ET weekdays) from a day before to a week after the earnings date Yahoo gives, and in the usual window for the next quarterly report (20 to 60 days after the next quarter end). A new filing also refreshes the SEC numbers immediately. A failed job is retried ten minutes later and shows as `lastError`; the other jobs are unaffected.

**Which reports are kept** (`src/watch/reports.ts`): the latest and previous 10-K, every 10-Q filed after the latest 10-K (this year so far), the 10-Qs of the year the latest 10-K covers, and the 10-Qs of the year before. (The fourth quarter is inside the 10-K.) Each is split into Items (10-K: Item 1, 1A, 7, 8...; 10-Q: Part I Items 1-4, Part II Items 1, 1A...) and stored gzipped. The raw search of a bookmarked company searches all kept reports. Only filings from the last 14 days are announced as news.

## Option evaluation

`GET /research/{symbol}/option-eval?type=call|put&side=buy|sell&strike=350&expiry=2027-01-15&qty=1[&narrate=0]` evaluates one option position; `GET /research/{symbol}/option-expirations[?date=]` lists the expiration dates (and, for a date, the strikes) that feed the form on stock.wiz-ai.cc's **Option eval** tab. The option chain itself was already here (`/options`, Yahoo, cached); the evaluation reads the contract from it.

What comes back (`src/options/`): the contract (bid, ask, last, volume, open interest, implied volatility; when the market is closed the last trade is used and `notes` says so, and a junk implied volatility is solved from the price); cost or credit, worst case (a sold call is unlimited), breakeven and the move needed; Black-Scholes delta, gamma, daily time decay, vega, chance of finishing in the money and of a profit at expiry (risk-free rate `RISK_FREE_RATE`, default 4%, dividend yield from Yahoo); the one-standard-deviation expected move; the stock's actual 30-day and 1-year volatility from daily closes against the option's implied volatility; earnings and ex-dividend dates against the expiry; a payoff table at expiry; and rule `checks` (trading cost, open interest, time left, breakeven against the expected move, chance of profit, price against actual movement, earnings, decay, worst case, far-from-the-price) read from the buyer's or the seller's side, each `good|fair|caution|danger|neutral`, rolled into `overall` (`Mostly favorable`, `Mixed`, `Leaning unfavorable`, `Mostly unfavorable`; a hard problem such as no liquidity, under 20% chance of profit or a lottery-ticket strike caps it at "leaning unfavorable").

`commentary` is a written read from the LLM gateway (`LLM_BASE_URL`, default `http://llm-gateway:8096`; model `LLM_MODEL`, default `deepseek-v4.1-flash`; it thinks before answering, so the budget is generous and takes 10-20 s). The model only sees the computed numbers and checks; it is told not to advise, and sentences that tell the reader what to do are dropped. If the gateway fails, `commentary` is null with `commentaryError` and everything else stands. `narrate=0` skips it (the page asks for the numbers first, then for the read). This is education and risk screening, not advice: it does not know the user's money or goals, and it never says buy or sell.

Tests: `tests/options.test.ts` (textbook Black-Scholes values, implied volatility round trip, scaling by contracts, buyer and seller checks, closed market, junk volatility, bad strikes and dates, earnings and dividends, the written read and its filter, the routes).
