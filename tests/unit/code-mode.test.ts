import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiTools, registerTools } from "../../src/tools/register.js";
import { TurnoClient } from "../../src/turno-client.js";

type Json = Record<string, any>;
interface Sent { method: string; path: string; body?: Json; signal: AbortSignal }

let sent: Sent[];
/** How the fake Turno answers. Returns undefined for the usual yes. */
let answer: (request: Sent) => Response | Promise<Response> | undefined;
let clients: Client[];
let accounts = 0;

beforeEach(() => {
  sent = [];
  answer = () => undefined;
  clients = [];
});
afterEach(() => Promise.all(clients.map((client) => client.close())));

const fetchImpl = (async (href: string, init: RequestInit) => {
  const request: Sent = {
    method: init.method!,
    path: new URL(href).pathname.replace("/v2", ""),
    body: init.body ? JSON.parse(init.body as string) : undefined,
    signal: init.signal!,
  };
  sent.push(request);
  await new Promise(setImmediate);
  return (await answer(request)) ?? Response.json({ data: { items: [{ id: 1, alias: "Cabin" }], current_page: 1, last_page: 1 } });
}) as unknown as typeof fetch;

async function connect(account = `secret-${++accounts}`): Promise<Client> {
  const turno = new TurnoClient({
    baseUrl: "https://api.test/v2", bearerToken: account, partnerId: "partner", egress: { url: "" }, fetchImpl,
  });
  const server = new Server({ name: "turno-mcp", version: "test" }, { capabilities: { tools: {} } });
  registerTools(server, { client: turno, logger: pino({ level: "silent" }) });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Json = {}): Promise<{ isError: boolean; body: any }> {
  const result = (await client.callTool({ name, arguments: args })) as Json;
  const text: string = result.content[0].text;
  try {
    return { isError: Boolean(result.isError), body: JSON.parse(text) };
  } catch {
    return { isError: Boolean(result.isError), body: text };
  }
}
const execute = async (client: Client, code: string, options: Json = {}) =>
  (await call(client, "code_mode_execute", { code, ...options })).body;
const apply = (client: Client, plan: Json) =>
  call(client, "code_mode_apply", { plan_id: plan.planId, confirm: true, expected: plan.byTool });

const writes = () => sent.filter(({ method }) => method !== "GET");
const THREE_PROBLEMS = `
  for (const title of ["one", "two", "three"]) await tools.turno_create_problem({ property_id: 1, title });
  return "planned";
`;

/** Arguments that satisfy a tool's schema. */
function sample(schema: Json): any {
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case "object":
      return Object.fromEntries((schema.required ?? []).map((key: string) => [key, sample(schema.properties[key])]));
    case "array": return [sample(schema.items)];
    case "number": return 1;
    case "boolean": return true;
    default: return "2026-12-31";
  }
}

async function describedTools(client: Client): Promise<Json[]> {
  const { reads, changes } = (await call(client, "code_mode_search")).body;
  return (await call(client, "code_mode_search", { tools: [...reads, ...changes] })).body.tools;
}

describe("code_mode_search", () => {
  it("offers every tool except the pinned exclusions", async () => {
    const client = await connect();
    const { count, reads, changes, notAvailable } = (await call(client, "code_mode_search")).body;
    expect(notAvailable.map((t: Json) => t.name)).toEqual(["turno_oauth_token_exchange"]);
    expect([...reads, ...changes, "turno_oauth_token_exchange"].sort()).toEqual(apiTools.map((t) => t.name).sort());
    expect(count).toBe(48);
  });

  it("ranks by keyword and explains single tools", async () => {
    const client = await connect();
    const found = (await call(client, "code_mode_search", { query: "create an assignment" })).body;
    expect(found.matches.slice(0, 5).map((t: Json) => t.name)).toContain("turno_create_assignment");
    const { tools, notAvailable } = (await call(client, "code_mode_search", { tools: ["turno_get_project", "turno_oauth_token_exchange", "nope"] })).body;
    expect(tools).toMatchObject([{ kind: "read", signature: "tools.turno_get_project(args: { id: number })" }]);
    expect(notAvailable.map((t: Json) => t.reason)).toEqual([expect.stringContaining("credentials"), "no such tool"]);
  });

  it("tells clients which code mode tool can change something", async () => {
    const { tools } = await (await connect()).listTools();
    const hints = Object.fromEntries(tools.filter((t) => t.name.startsWith("code_mode_")).map((t) => [t.name, t.annotations]));
    expect(hints).toEqual({
      code_mode_search: { readOnlyHint: true },
      code_mode_execute: { readOnlyHint: true },
      code_mode_apply: { readOnlyHint: false, destructiveHint: true },
    });
    expect(tools.find((t) => t.name === "code_mode_apply")!.inputSchema.properties!.expected)
      .toMatchObject({ type: "object", additionalProperties: { type: "number" } });
  });
});

describe("reads", () => {
  it("joins parsed answers and returns only the summary", async () => {
    answer = ({ path }) => path === "/properties"
      ? Response.json({ data: { items: [{ id: 7, alias: "Cabin", address: "not returned" }] } })
      : Response.json({ data: [{ id: 3 }, { id: 4 }] });
    const out = await execute(await connect(), `
      const { data } = await tools.turno_list_properties({ limit: 100 });
      const cleaners = await Promise.all(data.items.map(({ id }) => tools.turno_get_property_contractors({ id })));
      return data.items.map(({ alias }, i) => ({ alias, cleaners: cleaners[i].data.length }));
    `);
    expect(out.result).toEqual([{ alias: "Cabin", cleaners: 2 }]);
    expect(out.toolCalls).toEqual({ total: 2, failed: 0, byTool: { turno_list_properties: 1, turno_get_property_contractors: 1 } });
    expect(JSON.stringify(out)).not.toContain("not returned");
  });

  it("runs at most five calls at a time", async () => {
    let open = 0;
    let most = 0;
    answer = async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      return Response.json({});
    };
    const out = await execute(await connect(), `
      return (await Promise.all(Array.from({ length: 20 }, (_, id) => tools.turno_get_project({ id })))).length;
    `);
    expect(out.result).toBe(20);
    expect(most).toBe(5);
  });

  it("throws when Turno refuses, or answers 200 with an error", async () => {
    const client = await connect();
    const attempt = `try { return await tools.turno_get_userinfo(); } catch (e) { return [e.name, e.message]; }`;
    answer = () => Response.json({ error: "Unauthenticated." }, { status: 401 });
    expect((await execute(client, attempt)).result).toEqual(["ToolError", expect.stringContaining("401")]);
    answer = () => Response.json({ error: "nope" });
    expect((await execute(client, attempt)).result).toEqual(["ToolError", expect.stringContaining("nope")]);
  });

  it("refuses bad arguments and excluded tools before any request", async () => {
    const client = await connect();
    for (const [code, message] of [
      ["tools.turno_get_project({ id: 'one' })", "Expected number"],
      ["tools.turno_get_project({ id: 1, limt: 2 })", "Unrecognized key"],
      ["tools.turno_create_problem({})", "Required"],
      ["tools.turno_oauth_token_exchange({})", "not available in code mode"],
    ]) {
      const out = await execute(client, `return ${code}`);
      expect(out).toMatchObject({ error: "code_mode_script_error", message: expect.stringContaining(message) });
    }
    expect(sent).toEqual([]);
  });

  it.each<[string, typeof answer]>([
    ["request", ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })],
    ["answer", async ({ signal }) => new Response(new ReadableStream({
      start: (stream) => signal.addEventListener("abort", () => stream.error(signal.reason), { once: true }),
    }))],
  ])("aborts an open %s at the deadline and doesn't retry it", async (_name, open) => {
    answer = open;
    const out = await execute(await connect(), "return tools.turno_list_projects()", { timeoutMs: 200 });
    expect(out.limit).toBe("timeout");
    expect(sent[0].signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sent).toHaveLength(1);
  });

  it("fails a script that skips an await or carries on past a limit", async () => {
    const client = await connect();
    expect((await execute(client, "tools.turno_list_projects(); return 1;")).name).toBe("UnawaitedToolCall");
    const out = await execute(client, `
      for (let id = 0; id < 101; id++) { try { await tools.turno_delete_project({ id }); } catch {} }
    `);
    expect(out).toMatchObject({ limit: "tool_calls", plan: expect.stringContaining("discarded") });
    expect(writes()).toEqual([]);
  });
});

describe("changes", () => {
  it("are planned, then made exactly once, only with confirm and the right counts", async () => {
    const client = await connect();
    const { plan } = await execute(client, THREE_PROBLEMS);
    expect(plan.byTool).toEqual({ turno_create_problem: 3 });
    expect(plan.changes.map((c: Json) => c.args.title)).toEqual(["one", "two", "three"]);

    expect((await call(client, "code_mode_apply", { plan_id: plan.planId })).isError).toBe(false);
    for (const expected of [undefined, {}, { turno_create_problem: 2 }, { turno_create_problem: 3, turno_delete_project: 1 }]) {
      expect((await call(client, "code_mode_apply", { plan_id: plan.planId, confirm: true, expected })).isError).toBe(true);
    }
    expect((await apply(client, { ...plan, planId: "x" })).isError).toBe(true);
    expect(sent).toEqual([]);

    const [first, second] = await Promise.all([apply(client, plan), apply(client, plan)]);
    expect([first.body.status, second.body.status]).toEqual(["done", "running"]);
    expect((await apply(client, plan)).body.status).toBe("done");
    expect(sent.map(({ method, body }) => [method, body!.title])).toEqual([["POST", "one"], ["POST", "two"], ["POST", "three"]]);
  });

  it.each([
    ["an error status", () => Response.json({ message: "nope" }, { status: 422 })],
    ["a 5xx, which may have gone through", () => Response.json({}, { status: 502 })],
    ["a dropped connection, which may have gone through", () => Promise.reject(new TypeError("fetch failed"))],
    ["an error in a 200", () => Response.json({ error: "nope" })],
  ])("stop for good at the first failure, without resending: %s", async (_name, refuse) => {
    answer = () => (sent.length === 2 ? refuse() : undefined);
    const client = await connect();
    const { plan } = await execute(client, THREE_PROBLEMS);
    for (let i = 0; i < 2; i++) {
      const { isError, body } = await apply(client, plan);
      expect(isError).toBe(true);
      expect(body).toMatchObject({ status: "failed", done: 1, notRun: 1 });
    }
    expect(sent).toHaveLength(2);
  });

  it("are sent again after a 429, which Turno refused unread", async () => {
    answer = () => (sent.length === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "0" } }) : undefined);
    const client = await connect();
    const { plan } = await execute(client, "await tools.turno_delete_project({ id: 1 })");
    expect((await apply(client, plan)).body.status).toBe("done");
    expect(sent).toHaveLength(2);
  });

  it("leave no plan when the script fails, and point out exact repeats", async () => {
    const client = await connect();
    const cancel = "await tools.turno_cancel_assignment({ project_id: 1 });";
    expect((await execute(client, `${cancel} throw new Error("stop");`)).plan).toContain("discarded");
    expect((await execute(client, `${cancel} ${cancel}`)).plan.warning).toMatch(/^Steps 2 /);
  });

  it("belong to one account and outlive the request that planned them", async () => {
    const { plan } = await execute(await connect("a"), THREE_PROBLEMS);
    expect((await call(await connect("a"), "code_mode_apply", { plan_id: plan.planId })).body.planId).toBe(plan.planId);
    expect((await apply(await connect("b"), plan)).isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("every tool", () => {
  it("runs each read as GET requests only", async () => {
    const client = await connect();
    const reads = (await describedTools(client)).filter(({ kind }) => kind === "read");
    for (const { name, inputSchema } of reads) {
      sent = [];
      const out = await execute(client, `return tools.${name}(${JSON.stringify(sample(inputSchema))})`);
      expect(out, name).toHaveProperty("result");
      expect(sent.map(({ method }) => method), name).toEqual(["GET"]);
    }
  });

  it("only plans each change, and apply sends it as one write", async () => {
    const client = await connect();
    const changes = (await describedTools(client)).filter(({ kind }) => kind === "change");
    for (const { name, inputSchema } of changes) {
      sent = [];
      const { plan } = await execute(client, `await tools.${name}(${JSON.stringify(sample(inputSchema))})`);
      expect(plan.byTool, name).toEqual({ [name]: 1 });
      expect(sent, name).toEqual([]);
      expect((await apply(client, plan)).body.status, name).toBe("done");
      expect(sent.map(({ method }) => method !== "GET"), name).toEqual([true]);
    }
  });

  it("called directly, sends a read again after a 502 but a write only once, with a warning", async () => {
    const client = await connect();
    answer = () => new Response("{}", { status: 502, headers: { "retry-after": "0" } });
    const { tools } = await client.listTools();
    const once: string[] = [];
    for (const { name, inputSchema } of tools.filter((t) => !t.name.startsWith("code_mode_"))) {
      sent = [];
      const { isError, body } = await call(client, name, sample(inputSchema));
      const isRead = sent[0].method === "GET";
      if (!isRead) once.push(name);
      expect(isError, name).toBe(true);
      expect(sent, name).toHaveLength(isRead ? 3 : 1);
      expect(body.includes("It may have gone through, so check Turno before trying again."), name).toBe(!isRead);
    }
    expect(once.sort()).toEqual([...apiTools.filter((t) => t.destructive).map((t) => t.name), "turno_oauth_token_exchange"].sort());
  });

  it("refuses a write behind a tool that isn't marked destructive", async () => {
    const list = apiTools.find((t) => t.name === "turno_list_reviews")!;
    const handler = list.handler;
    list.handler = async (_args, ctx) => { await ctx.client.post("/reviews"); return { content: [] }; };
    try {
      const out = await execute(await connect(), "return tools.turno_list_reviews()");
      expect(out.message).toContain("permits only read-only requests");
      expect(sent).toEqual([]);
    } finally {
      list.handler = handler;
    }
  });
});
