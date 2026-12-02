/** Small fetch helpers shared by the research providers: a timeout, JSON/text bodies, readable HTML. */

export class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

async function request(url: string, userAgent: string, accept: string, timeoutMs: number): Promise<Response> {
    const res = await fetch(url, { headers: { "User-Agent": userAgent, Accept: accept }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
        throw new HttpError(res.status, `${new URL(url).host} answered ${res.status}`);
    }
    return res;
}

export async function getJson<T = unknown>(url: string, userAgent: string, timeoutMs = 20000): Promise<T> {
    return (await (await request(url, userAgent, "application/json", timeoutMs)).json()) as T;
}

export async function getText(url: string, userAgent: string, timeoutMs = 45000): Promise<string> {
    return (await request(url, userAgent, "text/html,*/*", timeoutMs)).text();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–" };

/** HTML to plain text with block breaks kept, so passages can be cut on paragraph boundaries. */
export function htmlToText(html: string): string {
    return html
        .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, " ")
        .replace(/<\/(p|div|tr|li|h[1-6]|table)>|<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCharCode(parseInt(n, 16)))
        .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
        .replace(/[ \t\u00a0]+/g, " ")
        .replace(/ ?\n ?/g, "\n")
        .replace(/\n{2,}/g, "\n")
        .trim();
}
