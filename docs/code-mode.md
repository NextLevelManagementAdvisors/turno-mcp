# Code mode

Three tools let one script do the work of many tool calls:

- `code_mode_search` finds tools. Pass keywords in `query`, exact names in `tools` for argument schemas, or nothing for the whole list. Each tool is a `read` or a `change`.
- `code_mode_execute` runs an async function body (or arrow function) in a sandbox. Reads run. Changes are only planned.
- `code_mode_apply` makes the planned changes, after a person has agreed to them.

Only the value the script returns, its console output and the call counts go back to the caller.

```js
const { data } = await tools.turno_list_properties({ limit: 100 });
const jobs = await Promise.all(data.items.map(({ id }) =>
  tools.turno_list_projects({ properties: String(id), start: "2026-01-01", end: "2026-01-31", limit: 100 })));
return data.items.map(({ alias }, i) => ({ alias, jobs: jobs[i].data.total }));
```

Answers arrive parsed. A failed call throws `ToolError`. Lists come in pages, so compare `data.current_page` with `data.last_page` before trusting a sum.

## Changes

When a script calls a tool that would change something, the call is checked against the tool's schema and added to a plan. The script gets `{ planned: true, step }` back, so it can't use the result of a change, such as a new id: apply the first plan, then write a second script.

The response lists every planned change with its arguments. Show those to the person. Once they agree, call `code_mode_apply` with `plan_id`, `confirm: true` and `expected` set to the plan's `byTool` counts, so the counts also show on the client's approval prompt.

- Apply runs the stored calls, not the script, one at a time and in order.
- It stops at the first failure, and that plan never continues.
- It sends each change once, as this server does with every write. After a timeout, a dropped connection or a 5xx the change may have gone through, so it counts as failed instead of being sent again. Only a 429 is retried.
- It starts no new step after 90 seconds. Calling it again continues with the rest.
- Calling it again on a finished plan reports the outcomes and changes nothing.
- A plan lasts one hour, belongs to one set of Turno credentials, and is lost on a restart.

## Not available

`turno_oauth_token_exchange`: it takes and returns credentials. Call it directly.

## Safeguards

- A tool marked `destructive` is planned, never run, by a script. Mark a new tool correctly: that flag is what decides.
- The flag isn't the only guard. While a script runs, `TurnoClient` refuses every request that isn't a GET ([src/request-scope.ts](../src/request-scope.ts)). All requests must go through `TurnoClient`.
- Scripts run in QuickJS compiled to WebAssembly, with no network, filesystem, timers or credentials. Don't swap it for Node's `vm`, which is not a security boundary: one process serves many users.
- `tests/unit/code-mode.test.ts` runs every read and applies every change against a fake Turno.

Each run has 120 seconds, 100 tool calls (five at a time), 64 MB of memory and 200,000 result characters. Pass `timeoutMs` to lower the deadline.

`src/tools/code-mode.ts`, `code-mode-plans.ts` and `code-mode-sandbox.ts` know nothing about Turno. `src/tools/code-mode-tools.ts` connects them to this server's tools.
