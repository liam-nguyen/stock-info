import { config } from "../config";

/**
 * The written read of an option position, from the house LLM gateway. The model gets only the computed numbers and the rule checks
 * and may not give personal advice; if the gateway fails the evaluation still ships with the numbers and checks (commentary: null).
 */
export interface Commentary {
    summary: string;
    worksIf: string[];
    risks: string[];
    alternatives: string[];
    askYourself: string[];
}

const SYSTEM = [
    "You explain an options position to someone who is learning. You are given computed numbers and rule checks about ONE possible position.",
    "Rules: use only the numbers provided, never invent data; plain words, no jargon without a one-line explanation; short.",
    "You are not a financial adviser. Do NOT tell the reader to buy, sell, enter or avoid the trade, and do not predict the stock; say what the numbers imply, what has to be true for the position to make money, and what the main risks are.",
    "Return ONLY a JSON object with these keys: summary (string, at most 3 sentences), works_if (array of at most 3 short strings), risks (array of at most 3 short strings), alternatives (array of at most 2 short strings: other structures or dates a learner could study, framed as things to look at, not advice), ask_yourself (array of at most 3 short questions the reader should answer before deciding).",
].join("\n");

const ADVICE = /\b(you should (buy|sell|enter|take|avoid|skip|go|open|close|trade)|i (would )?(recommend|suggest|advise)|i'd (buy|sell)|go ahead and|definitely (buy|sell)|take this trade)\b/i;

const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
const list = (v: unknown, max: number, n: number): string[] =>
    (Array.isArray(v) ? v : []).map((x) => clip(x, n)).filter((x) => x.length > 0 && !ADVICE.test(x)).slice(0, max);

/** Parse the model's answer (it may wrap JSON in prose or fences) into a clean Commentary, or null. */
export function parseCommentary(text: string): Commentary | null {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
        return null;
    }
    try {
        const j = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
        const summary = clip(j.summary, 700)
            .split(/(?<=[.!?])\s+/)
            .filter((s) => !ADVICE.test(s))
            .slice(0, 3)
            .join(" ");
        if (!summary) {
            return null;
        }
        return { summary, worksIf: list(j.works_if, 3, 220), risks: list(j.risks, 3, 220), alternatives: list(j.alternatives, 2, 220), askYourself: list(j.ask_yourself, 3, 220) };
    } catch {
        return null;
    }
}

async function ask(facts: unknown, maxTokens: number): Promise<string> {
    const res = await fetch(`${config.llmBaseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "stock-api/2.0", "x-workflow": "stock-option-eval" },
        body: JSON.stringify({
            model: config.llmModel,
            temperature: 0.2,
            max_tokens: maxTokens,
            messages: [
                { role: "system", content: SYSTEM },
                { role: "user", content: JSON.stringify(facts) },
            ],
        }),
        signal: AbortSignal.timeout(config.llmTimeoutMs),
    });
    if (!res.ok) {
        throw new Error(`the language model service answered ${res.status}`);
    }
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return body.choices?.[0]?.message?.content ?? "";
}

/**
 * One try, and one retry with a bigger budget when a reasoning model spent the first on thinking. The retry only happens if the first
 * answer came back quickly: the whole call has to finish inside graph-api's 30 second limit.
 */
export async function narrate(facts: unknown): Promise<Commentary> {
    const started = Date.now();
    // The model thinks before it answers and the thinking counts against the budget: leave room (an empty answer means it ran out).
    let text = await ask(facts, 4000);
    let parsed = parseCommentary(text);
    if (!parsed && Date.now() - started < 12000) {
        text = await ask(facts, 9000);
        parsed = parseCommentary(text);
    }
    if (!parsed) {
        console.error("[stock-api] option read unusable:", text.slice(0, 300).replace(/\s+/g, " "));
        throw new Error("the language model did not return a usable answer");
    }
    return parsed;
}
