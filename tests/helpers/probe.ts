/**
 * In-process HTTP probe: drives the real express app through `app.handle()`
 * with a minimal fake req/res. Route tests therefore exercise real routing,
 * query parsing and middleware while never opening a socket — the suite works
 * with the network down.
 */

export interface ProbeResult {
  status: number;
  body: unknown;
  text: string;
  headers: Record<string, unknown>;
  /** Set when express's final callback received an error (unhandled by middleware). */
  error?: unknown;
}

export interface ProbeOptions {
  method?: string;
  url: string;
  headers?: Record<string, string>;
}

/** Express's public types don't expose `handle`, so the probe takes the app as unknown. */
interface ProbeApp {
  handle(req: unknown, res: unknown, done?: (err?: unknown) => void): void;
}

export async function requestApp(app: unknown, options: ProbeOptions): Promise<ProbeResult> {
  const headers: Record<string, unknown> = {};
  const result: ProbeResult = { status: 200, body: undefined, text: "", headers };

  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const res: Record<string, unknown> = {
    statusCode: 200,
    headersSent: false,
    finished: false,
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = value;
      return this;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    removeHeader(name: string) {
      delete headers[name.toLowerCase()];
    },
    writeHead(statusCode: number, hdrs?: Record<string, unknown>) {
      this.statusCode = statusCode;
      if (hdrs) {
        for (const [key, value] of Object.entries(hdrs)) {
          headers[key.toLowerCase()] = value;
        }
      }
      return this;
    },
    write(chunk: unknown) {
      result.text += String(chunk);
      return true;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined && chunk !== null) {
        result.text += String(chunk);
      }
      this.headersSent = true;
      this.finished = true;
      result.status = this.statusCode as number;
      result.body = parseBody(result.text, headers["content-type"]);
      finish();
      return this;
    },
    get headers() {
      return headers;
    },
  };

  const req = {
    method: options.method ?? "GET",
    url: options.url,
    headers: options.headers ?? {},
    httpVersion: "1.1",
    socket: {},
    connection: {},
  };

  (app as ProbeApp).handle(req, res, (err?: unknown) => {
    if (err !== undefined && err !== null) {
      result.error = err;
    }
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`probe timed out: ${options.method ?? "GET"} ${options.url}`)), 3000);
  });

  try {
    await Promise.race([finished, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  return result;
}

function parseBody(text: string, contentType: unknown): unknown {
  if (typeof contentType === "string" && contentType.includes("application/json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}
