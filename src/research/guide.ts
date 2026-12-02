import type { CuratedItem, Unit } from "./types";

/**
 * The learning layer: for each key statistic, what it means and common rules of thumb for reading it.
 * These are rough guides for someone learning, not advice: every industry has its own normal (banks carry more debt,
 * software earns fatter margins), so the tooltip says to compare within the same industry.
 */
export type Tone = "good" | "fair" | "caution" | "danger" | "neutral";

interface Band {
    /** The band holds values below this number (the last band is open ended). */
    upTo: number;
    tone: Tone;
    label: string;
    note: string;
}

interface Indicator {
    field: string;
    label: string;
    unit: Unit;
    what: string;
    formula?: string;
    watch: string;
    bands: Band[];
}

const GROWTH_PRICE_BANDS = (what: string): Band[] => [
    { upTo: 0, tone: "neutral", label: "Not meaningful", note: "Growth is zero or negative, so this ratio says little." },
    { upTo: 1, tone: "good", label: "Cheap for its growth", note: `${what} is low compared with how fast earnings are expected to grow.` },
    { upTo: 2, tone: "fair", label: "Fairly priced for its growth", note: "The price roughly matches the expected growth." },
    { upTo: 3, tone: "caution", label: "Pricey for its growth", note: "You are paying a lot for each point of expected growth." },
    { upTo: Infinity, tone: "danger", label: "Very pricey for its growth", note: "The price assumes growth far above what analysts expect." },
];

const PE_BANDS: Band[] = [
    { upTo: 8, tone: "neutral", label: "Very low", note: "Cheap on paper, but the market may expect profits to fall. Check why before calling it a bargain." },
    { upTo: 15, tone: "good", label: "Reasonable", note: "You pay under $15 for each $1 of yearly profit." },
    { upTo: 25, tone: "fair", label: "Fair", note: "Typical for a healthy company; steady growers often sit here." },
    { upTo: 40, tone: "caution", label: "Pricey", note: "The price already assumes strong growth continues." },
    { upTo: Infinity, tone: "danger", label: "Very pricey", note: "Expensive against profits; little room for disappointment." },
];

export const INDICATORS: Indicator[] = [
    {
        field: "pe_trailing",
        label: "P/E",
        unit: "ratio",
        what: "How many dollars you pay for $1 of the company's profit over the last year.",
        formula: "Price ÷ earnings per share (last 12 months)",
        watch: "Compare with the same industry: fast growers deserve a higher P/E. A low P/E can also mean the market expects trouble.",
        bands: PE_BANDS,
    },
    {
        field: "pe_forward",
        label: "Forward P/E",
        unit: "ratio",
        what: "The same idea as P/E, but using the profit analysts expect over the next year.",
        formula: "Price ÷ expected earnings per share (next 12 months)",
        watch: "It is a forecast, so it is only as good as the estimates. Forward P/E below the trailing P/E means profits are expected to grow.",
        bands: PE_BANDS,
    },
    {
        field: "peg",
        label: "PEG",
        unit: "ratio",
        what: "P/E adjusted for growth: is a high P/E justified by fast growth?",
        formula: "P/E ÷ expected yearly earnings growth (%)",
        watch: "Uses a growth forecast, which can be wrong. Best for companies that are growing; unreliable when growth is near zero.",
        bands: GROWTH_PRICE_BANDS("The price"),
    },
    {
        field: "pegy",
        label: "PEGY",
        unit: "ratio",
        what: "PEG that also counts the dividend you are paid while you wait.",
        formula: "P/E ÷ (expected earnings growth % + dividend yield %)",
        watch: "Helps compare dividend payers with non-payers. Same caveat as PEG: it depends on a growth forecast.",
        bands: GROWTH_PRICE_BANDS("The price, counting the dividend,"),
    },
    {
        field: "price_to_sales",
        label: "Price / sales",
        unit: "ratio",
        what: "What the market pays for each $1 of yearly revenue.",
        formula: "Market value ÷ revenue (last 12 months)",
        watch: "Useful when profits are small or negative. Software and other high-margin businesses normally trade higher than retailers.",
        bands: [
            { upTo: 2, tone: "good", label: "Low", note: "Modest price for each dollar of sales." },
            { upTo: 5, tone: "fair", label: "Moderate", note: "Typical for a company with decent margins." },
            { upTo: 10, tone: "caution", label: "High", note: "Needs strong margins and growth to justify." },
            { upTo: Infinity, tone: "danger", label: "Very high", note: "The price assumes years of excellent results." },
        ],
    },
    {
        field: "price_to_book",
        label: "Price / book",
        unit: "ratio",
        what: "The price compared with what the company's assets are worth on its books (assets minus debts).",
        formula: "Market value ÷ shareholders' equity",
        watch: "Matters most for banks and asset-heavy firms. Companies that buy back lots of stock, like Apple, can show a very high number without trouble.",
        bands: [
            { upTo: 1, tone: "neutral", label: "Below book value", note: "Can be a bargain, or a sign the assets are worth less than listed." },
            { upTo: 3, tone: "good", label: "Reasonable", note: "A modest premium over the books." },
            { upTo: 6, tone: "fair", label: "Premium", note: "You pay for earning power beyond the assets." },
            { upTo: Infinity, tone: "caution", label: "High premium", note: "The books explain little of the price; check profitability instead." },
        ],
    },
    {
        field: "dividend_yield",
        label: "Dividend yield",
        unit: "pct",
        what: "The yearly cash dividend as a share of the price.",
        formula: "Dividend per share ÷ price",
        watch: "An unusually high yield can mean the price has fallen because a cut is expected. Low or zero is normal for growth companies.",
        bands: [
            { upTo: 0.01, tone: "neutral", label: "No dividend", note: "The company keeps its profit to reinvest." },
            { upTo: 1, tone: "neutral", label: "Small", note: "A token payout; the return is mainly from the price." },
            { upTo: 4, tone: "good", label: "Healthy", note: "A solid payout that the company can usually afford." },
            { upTo: 6, tone: "fair", label: "High", note: "Generous; check that earnings cover it." },
            { upTo: Infinity, tone: "caution", label: "Very high", note: "Often a warning that the payout may be cut." },
        ],
    },
    {
        field: "debt_to_equity",
        label: "Debt / equity",
        unit: "ratio",
        what: "How much the company has borrowed compared with what its owners have put in.",
        formula: "Total debt ÷ shareholders' equity",
        watch: "Banks, utilities and real estate normally carry far more debt than tech or consumer firms. Compare within the industry.",
        bands: [
            { upTo: 0.5, tone: "good", label: "Low debt", note: "Little borrowing against its equity." },
            { upTo: 1.5, tone: "fair", label: "Moderate", note: "A normal amount of borrowing for most industries." },
            { upTo: 3, tone: "caution", label: "High", note: "Interest costs can squeeze profits in a downturn." },
            { upTo: Infinity, tone: "danger", label: "Very high", note: "Heavily borrowed; a bad year could be risky." },
        ],
    },
    {
        field: "roe",
        label: "Return on equity",
        unit: "pct",
        what: "How much profit the company makes for each $1 of its owners' money.",
        formula: "Net income ÷ shareholders' equity",
        watch: "A very high ROE can come from heavy borrowing or share buybacks shrinking equity, not only from a great business.",
        bands: [
            { upTo: 0, tone: "danger", label: "Losing money", note: "Negative: the company lost money for its owners." },
            { upTo: 8, tone: "caution", label: "Weak", note: "Low return for the capital used." },
            { upTo: 15, tone: "fair", label: "Decent", note: "A reasonable return." },
            { upTo: Infinity, tone: "good", label: "Strong", note: "Turns owners' money into profit efficiently." },
        ],
    },
    {
        field: "profit_margin",
        label: "Profit margin",
        unit: "pct",
        what: "How many cents of each $1 of sales end up as profit.",
        formula: "Net income ÷ revenue",
        watch: "Grocers live on 2–3%, software on 20%+. Compare with the same industry and watch the trend.",
        bands: [
            { upTo: 0, tone: "danger", label: "Losing money", note: "Costs are higher than sales." },
            { upTo: 5, tone: "caution", label: "Thin", note: "Little cushion if costs rise." },
            { upTo: 10, tone: "fair", label: "Okay", note: "A normal margin for many businesses." },
            { upTo: Infinity, tone: "good", label: "Healthy", note: "Keeps a good share of each sale." },
        ],
    },
    {
        field: "revenue_growth_fy",
        label: "Revenue growth",
        unit: "pct",
        what: "How much yearly sales grew compared with the year before (from the 10-K).",
        formula: "(This year's revenue − last year's) ÷ last year's",
        watch: "Growth bought by heavy spending or one-off events is less valuable. Look at several years.",
        bands: [
            { upTo: 0, tone: "danger", label: "Shrinking", note: "Sales fell versus last year." },
            { upTo: 5, tone: "caution", label: "Slow", note: "Barely growing; may be a mature business." },
            { upTo: 15, tone: "fair", label: "Steady", note: "Healthy, sustainable growth." },
            { upTo: Infinity, tone: "good", label: "Fast", note: "Sales are growing quickly." },
        ],
    },
];

export function assess(ind: Indicator, value: number): { tone: Tone; label: string; note: string } {
    const band = ind.bands.find((b) => value < b.upTo) ?? ind.bands[ind.bands.length - 1];
    return { tone: band.tone, label: band.label, note: band.note };
}

export interface Highlight {
    field: string;
    label: string;
    value: number;
    unit: Unit;
    source: string;
    period?: string;
    agreement: CuratedItem["agreement"];
    others: CuratedItem["others"];
    assessment: { tone: Tone; label: string; note: string };
    learn: { what: string; formula?: string; watch: string; ranges: { from: number | null; to: number | null; tone: Tone; label: string }[] };
}

/** The key-stat cards: the curated values for the fields above, each with a verdict and the teaching text. */
export function highlights(items: CuratedItem[]): Highlight[] {
    const out: Highlight[] = [];
    for (const ind of INDICATORS) {
        const item = items.find((i) => i.field === ind.field);
        if (!item || typeof item.value !== "number") {
            continue;
        }
        out.push({
            field: ind.field,
            label: ind.label,
            value: item.value,
            unit: ind.unit,
            source: item.source,
            period: item.period,
            agreement: item.agreement,
            others: item.others,
            assessment: assess(ind, item.value),
            learn: {
                what: ind.what,
                formula: ind.formula,
                watch: ind.watch,
                ranges: ind.bands.map((b, i) => ({ from: i === 0 ? null : ind.bands[i - 1].upTo, to: Number.isFinite(b.upTo) ? b.upTo : null, tone: b.tone, label: b.label })),
            },
        });
    }
    return out;
}
