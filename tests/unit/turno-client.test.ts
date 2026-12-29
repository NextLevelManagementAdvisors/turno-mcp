import { describe, it, expect } from "vitest";
import { TurnoClient, TurnoApiError, TurnoCloudflareError } from "../../src/turno-client.js";

const CF_CHALLENGE_BODY =
  `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head>` +
  `<body><script>window._cf_chl_opt = { cRay: 'a2ddea647fda1f17', cType: 'managed', ` +
  `cZone: 'api.turnoverbnb.com' };</script>` +
  `<script src="https://challenges.cloudflare.com/turnstile"></script></body></html>`;

interface MockResponse {
  ok?: boolean;
  status: number;
  body?: string;
  headers?: Record<string, string>;
}

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function makeMockFetch(responder: (url: string) => MockResponse) {
  const calls: CapturedCall[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const opts = (init ?? {}) as RequestInit;
    calls.push({
      url: String(url),
      method: String(opts.method),
      headers: (opts.headers as Record<string, string>) ?? {},
      body: opts.body,
    });
    const r = responder(String(url));
    const ok = r.ok ?? (r.status >= 200 && r.status < 300);
    return {
      ok,
      status: r.status,
      text: async () => r.body ?? "{}",
      headers: {
        get: (k: string) => (r.headers ?? {})[k.toLowerCase()] ?? null,
      },
    } as unknown as Response;
  };
  return { fetchImpl, calls };
}

describe("TurnoClient", () => {
  it("encodes array query params as `?foo[]=1&foo[]=2`", async () => {
    const { fetchImpl, calls } = makeMockFetch(() => ({ status: 200, body: "{}" }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      partnerId: "00000000-0000-0000-0000-000000000001",
      fetchImpl,
    });
    await c.get("/bookings", { query: { properties: [1, 2, 3], limit: 5 } });
    const url = calls[0].url;
    expect(url).toMatch(/^https:\/\/api\.test\/v2\/bookings\?/);
    // [] are kept literal — Turno's PHP-style collection syntax expects it.
    expect(url).toContain("properties[]=1");
    expect(url).toContain("properties[]=2");
    expect(url).toContain("properties[]=3");
    expect(url).toContain("limit=5");
  });

  it("sends both Authorization: Bearer and TBNB-Partner-ID", async () => {
    const { fetchImpl, calls } = makeMockFetch(() => ({ status: 200, body: "{}" }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "my-jwt",
      partnerId: "11111111-2222-3333-4444-555555555555",
      fetchImpl,
    });
    await c.get("/userinfo");
    expect(calls[0].headers.Authorization).toBe("Bearer my-jwt");
    expect(calls[0].headers["TBNB-Partner-ID"]).toBe(
      "11111111-2222-3333-4444-555555555555",
    );
  });

  it("omits TBNB-Partner-ID when partnerId is not set", async () => {
    const { fetchImpl, calls } = makeMockFetch(() => ({ status: 200, body: "{}" }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      fetchImpl,
    });
    await c.get("/userinfo");
    expect(calls[0].headers["TBNB-Partner-ID"]).toBeUndefined();
  });

  it("throws TurnoApiError on non-retriable 4xx (e.g. 401)", async () => {
    const { fetchImpl } = makeMockFetch(() => ({
      status: 401,
      body: '{"error":"Unauthenticated."}',
    }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      partnerId: "00000000-0000-0000-0000-000000000001",
      fetchImpl,
    });
    await expect(c.get("/userinfo")).rejects.toBeInstanceOf(TurnoApiError);
    await expect(c.get("/userinfo")).rejects.toMatchObject({ status: 401 });
  });

  it("raises a distinct TurnoCloudflareError on a 403 Cloudflare challenge, keeping only cf_ray", async () => {
    const { fetchImpl } = makeMockFetch(() => ({
      status: 403,
      body: CF_CHALLENGE_BODY,
    }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      partnerId: "00000000-0000-0000-0000-000000000001",
      fetchImpl,
    });
    const err = await c.get("/properties").catch((e) => e);
    expect(err).toBeInstanceOf(TurnoCloudflareError);
    expect(err).not.toBeInstanceOf(TurnoApiError);
    expect((err as TurnoCloudflareError).cfRay).toBe("a2ddea647fda1f17");
    // The multi-KB challenge page must never leak into the error message.
    expect((err as Error).message).not.toContain("_cf_chl_opt");
    expect((err as Error).message).not.toContain("<!DOCTYPE");
    expect((err as Error).message).toContain("cf_ray=a2ddea647fda1f17");
    expect((err as Error).message).toMatch(/NOT an auth failure/i);
  });

  it("keeps a genuine JSON 403 as a TurnoApiError (not a Cloudflare block)", async () => {
    const { fetchImpl } = makeMockFetch(() => ({
      status: 403,
      body: '{"message":"Unable to identify the requesting entity."}',
    }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      partnerId: "00000000-0000-0000-0000-000000000001",
      fetchImpl,
    });
    const err = await c.get("/properties").catch((e) => e);
    expect(err).toBeInstanceOf(TurnoApiError);
    expect(err).not.toBeInstanceOf(TurnoCloudflareError);
    expect((err as TurnoApiError).status).toBe(403);
  });

  it("reports cfRay=null when the challenge page omits a cRay", async () => {
    const { fetchImpl } = makeMockFetch(() => ({
      status: 403,
      body: "<title>Just a moment...</title>",
    }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      fetchImpl,
    });
    const err = await c.get("/properties").catch((e) => e);
    expect(err).toBeInstanceOf(TurnoCloudflareError);
    expect((err as TurnoCloudflareError).cfRay).toBeNull();
  });

  it("prefers the cf-ray response header over the body scrape when the header is present", async () => {
    const { fetchImpl } = makeMockFetch(() => ({
      status: 403,
      body: "<title>Just a moment...</title>",
      headers: { "cf-ray": "8f1c2e9a7bd1e4f2-SJC" },
    }));
    const c = new TurnoClient({
      baseUrl: "https://api.test/v2",
      bearerToken: "t",
      fetchImpl,
    });
    const err = await c.get("/properties").catch((e) => e);
    expect(err).toBeInstanceOf(TurnoCloudflareError);
    expect((err as TurnoCloudflareError).cfRay).toBe("8f1c2e9a7bd1e4f2-SJC");
  });
});

type Answer = (signal: AbortSignal) => Promise<Response>;

const ok: Answer = async () => Response.json({ id: 1 });
const status = (code: number): Answer =>
  async () => Response.json({ error: "no" }, { status: code, headers: { "retry-after": "0" } });
const cutOff = (fail: (stream: ReadableStreamDefaultController) => void) =>
  new Response(new ReadableStream({ start: fail }), { status: 200 });

/** After any of these, nobody can tell whether Turno did what it was asked. */
const UNCLEAR: Array<[string, Answer, Record<string, unknown>]> = [
  ["a 500", status(500), { name: "TurnoApiError", status: 500 }],
  ["a 502", status(502), { name: "TurnoApiError", status: 502 }],
  ["Cloudflare giving up on Turno (524)", status(524), { name: "TurnoApiError", status: 524 }],
  ["a dropped connection", () => Promise.reject(new TypeError("fetch failed")), { name: "TurnoNetworkError", timedOut: false }],
  ["a timeout", (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }), { name: "TurnoNetworkError", timedOut: true }],
  ["an answer that breaks off", async () => cutOff((stream) => stream.error(new TypeError("terminated"))), { name: "TurnoNetworkError", timedOut: false }],
  ["an answer that stalls", async (signal) => cutOff((stream) => {
    signal.addEventListener("abort", () => stream.error(signal.reason));
  }), { name: "TurnoNetworkError", timedOut: true }],
];
const WARNING = "It may have gone through, so check Turno before trying again.";

/** A client that gets these answers in turn. The last one repeats. */
function clientAnswered(...answers: Answer[]) {
  const sent: Array<{ method: string; url: string; body: unknown }> = [];
  const client = new TurnoClient({
    baseUrl: "https://api.test/v2",
    bearerToken: "t",
    timeoutMs: 20,
    fetchImpl: (async (url: string, { method, body, signal }: RequestInit) => {
      sent.push({ method: method!, url, body });
      return answers[Math.min(sent.length, answers.length) - 1](signal!);
    }) as unknown as typeof fetch,
  });
  return { client, sent };
}

describe.each(["post", "patch", "delete"] as const)("a failed %s", (method) => {
  const write = (client: TurnoClient) => client[method]("/projects/1", { body: { summary: "Turnover" } });

  it.each(UNCLEAR)("is not sent again after %s, and the caller is told to check first", async (_name, fail, error) => {
    const { client, sent } = clientAnswered(fail, ok);
    await expect(write(client)).rejects.toMatchObject({ ...error, message: expect.stringContaining(WARNING) });
    expect(sent).toHaveLength(1);
  });

  it("is sent again after a 429, which Turno refused unread", async () => {
    const { client, sent } = clientAnswered(status(429), status(429), ok);
    await expect(write(client)).resolves.toEqual({ id: 1 });
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((request) => JSON.stringify(request))).size).toBe(1);
  });

  it("is not sent a third time when a 429 is followed by a 502", async () => {
    const { client, sent } = clientAnswered(status(429), status(502), ok);
    await expect(write(client)).rejects.toMatchObject({ status: 502, message: expect.stringContaining(WARNING) });
    expect(sent).toHaveLength(2);
  });

  it.each([[400, 1], [401, 1], [404, 1], [409, 1], [422, 1], [429, 3]])("takes a %i as a clear no", async (code, times) => {
    const { client, sent } = clientAnswered(status(code));
    await expect(write(client)).rejects.toMatchObject({ status: code, message: expect.not.stringContaining("gone through") });
    expect(sent).toHaveLength(times);
  });

  it("doesn't take a redirect to nowhere as a clear no", async () => {
    const { client, sent } = clientAnswered(status(302), ok);
    await expect(write(client)).rejects.toMatchObject({ status: 302, message: expect.stringContaining(WARNING) });
    expect(sent).toHaveLength(1);
  });

  it("takes a Cloudflare challenge as a clear no", async () => {
    const { client, sent } = clientAnswered(async () => new Response(CF_CHALLENGE_BODY, { status: 403 }));
    await expect(write(client)).rejects.toMatchObject({
      name: "TurnoCloudflareError", message: expect.not.stringContaining("gone through"),
    });
    expect(sent).toHaveLength(1);
  });
});

describe("a failed get", () => {
  it.each(UNCLEAR)("is sent again after %s", async (_name, fail) => {
    const { client, sent } = clientAnswered(fail, ok);
    await expect(client.get("/projects")).resolves.toEqual({ id: 1 });
    expect(sent).toHaveLength(2);
  });

  it.each([429, 502])("gives up after three %i answers, with nothing to check", async (code) => {
    const { client, sent } = clientAnswered(status(code));
    await expect(client.get("/projects")).rejects.toMatchObject({
      status: code, message: expect.not.stringContaining("gone through"),
    });
    expect(sent).toHaveLength(3);
  });
});
