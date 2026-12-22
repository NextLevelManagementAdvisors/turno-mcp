import { z } from "zod";
import { requestScope } from "../request-scope.js";
import {
  formatToolError, shapeToJsonSchema, tool, type AnyToolDef, type ToolContext, type ToolResult,
} from "./_shared.js";
import { applyChanges, executeScript, searchTools, type CodeModeHost, type CodeModeReply } from "./code-mode.js";
import { PlanStore } from "./code-mode-plans.js";
import { DEFAULT_SANDBOX_LIMITS } from "./code-mode-sandbox.js";

/** Every tool is available to scripts except these. code_mode_search returns the reason. */
const EXCLUDED: Record<string, string> = {
  turno_oauth_token_exchange: "it takes and returns credentials; call the tool directly",
};

// Every MCP request gets a new Server, so plans live here, keyed by account.
const plansByAccount = new Map<string, PlanStore>();

function plansFor(accountKey: string): PlanStore {
  let plans = plansByAccount.get(accountKey);
  if (!plans) plansByAccount.set(accountKey, plans = new PlanStore());
  return plans;
}

/** Tools answer with JSON in a text block; a script gets it parsed. */
function resultValue(result: ToolResult): unknown {
  const text = result.content.map((item) => item.text).join("\n");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Turno answers a refused request with an error status, but don't rely on that alone. */
function reportsError(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const { error, success } = value as { error?: unknown; success?: unknown };
  return Boolean(error) || success === false;
}

function buildHost(tools: readonly AnyToolDef[], ctx: ToolContext): CodeModeHost {
  const available = tools.filter((t) => !EXCLUDED[t.name]).sort((a, b) => a.name.localeCompare(b.name));
  const byName = new Map(available.map((t) => [t.name, t]));

  const call = async (name: string, args: Record<string, unknown>) => {
    let result: ToolResult;
    try {
      result = await byName.get(name)!.handler(args, ctx);
    } catch (err) {
      result = formatToolError(err);
    }
    const value = resultValue(result);
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return { ok: !result.isError && !reportsError(value), value, text };
  };

  return {
    product: "Turno",
    tools: available.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: shapeToJsonSchema(t.inputShape),
      kind: t.destructive ? "change" : "read",
    })),
    notAvailable: EXCLUDED,
    plans: plansFor(ctx.client.accountKey),
    parseArgs: (name, args) => z.object(byName.get(name)!.inputShape).strict().parse(args),
    read: async (name, args, signal) => {
      const { ok, value, text } = await requestScope.run({ mode: "read", signal }, () => call(name, args));
      return ok ? { ok, value } : { ok, error: text };
    },
    change: async (name, args) => {
      const { ok, text } = await requestScope.run({ mode: "write" }, () => call(name, args));
      ctx.logger.info({ tool: name, ok }, "code mode change applied");
      return { ok, output: text };
    },
  };
}

function toResult({ value, isError }: CodeModeReply): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

/** The three code mode tools, over `tools`. */
export function codeModeTools(tools: readonly AnyToolDef[]): AnyToolDef[] {
  return [
    tool({
      name: "code_mode_search",
      description:
        "Find Turno tools for code_mode_execute. Pass query for keyword matches, tools for full input schemas by exact name, or no arguments to list all available tools. " +
        "Each tool is a read or a change; changes are planned by code_mode_execute and made by code_mode_apply.",
      annotations: { readOnlyHint: true },
      inputShape: {
        query: z.string().max(500).optional(),
        tools: z.array(z.string().max(128)).max(50).optional(),
        limit: z.number().int().min(1).max(50).default(10),
      },
      handler: async (args, ctx) => toResult(searchTools(buildHost(tools, ctx), args)),
    }),
    tool({
      name: "code_mode_execute",
      description:
        "Run JavaScript over Turno tools in one request. Use code_mode_search first. Pass an async function body or an async arrow expression. " +
        "Call await tools.<name>({...args}); each returns Turno's JSON answer, already parsed. A failed call throws ToolError. " +
        "This never changes anything in Turno. Reads run at once. A call that would change something is checked, added to a plan and returns { planned: true, step }; " +
        "its real result, such as a new id, is not available to the script. The response then holds the plan: show the person the changes, and call code_mode_apply once they agree. " +
        "Return a compact JSON-serializable summary. Intermediate results stay in the sandbox. Lists come in pages: compare data.current_page with data.last_page before trusting a sum. A script that fails leaves no plan. " +
        "The sandbox has no network, filesystem or credentials. Limits are 120 seconds, 100 calls, 64 MB of memory and 200,000 result characters. " +
        "Example: const { data } = await tools.turno_list_properties({ limit: 100 }); return data.items.map(({ id, alias }) => ({ id, alias }));",
      annotations: { readOnlyHint: true },
      inputShape: {
        code: z.string().trim().min(1).max(65_536).describe("JavaScript to run"),
        timeoutMs: z.number().int().positive().max(DEFAULT_SANDBOX_LIMITS.timeoutMs).optional(),
      },
      handler: async (args, ctx) => toResult(await executeScript(buildHost(tools, ctx), args, ctx.signal)),
    }),
    tool({
      name: "code_mode_apply",
      description:
        "DESTRUCTIVE: make the changes that a code_mode_execute run planned. This books cleaners, creates billable jobs, notifies people or deletes records in the live Turno account, depending on the plan. " +
        "Call it only after the person has seen the plan's changes and agreed to them. Runs exactly the planned calls, in order, without running the script again. " +
        "Without confirm: true it only shows the plan. It stops at the first failure and never retries. Calling it again never repeats a change: it reports the outcome, and continues only a plan that ran out of time.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      destructive: true,
      inputShape: {
        plan_id: z.string().describe("planId from code_mode_execute. Valid for one hour."),
        confirm: z.boolean().optional().describe("Must be true to make the changes. Without it, returns the plan and changes nothing."),
        expected: z.record(z.string(), z.number().int()).optional().describe("Required with confirm: the plan's byTool counts, e.g. {\"turno_create_project\": 12}. Must match the plan."),
      },
      handler: async (args, ctx) => toResult(await applyChanges(buildHost(tools, ctx), args, ctx.signal)),
    }),
  ];
}
