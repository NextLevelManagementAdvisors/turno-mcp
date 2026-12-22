import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Set while code mode runs a tool. TurnoClient, the only way out of this server
 * to Turno, behaves differently inside it:
 *
 *   read   a code_mode_execute script is behind the request. Anything but a GET
 *          is refused, and the script's deadline aborts it.
 *   write  code_mode_apply is making one planned change. The client doesn't
 *          resend it after a timeout or a 5xx, because the first attempt may
 *          have gone through.
 */
export type RequestScope = { mode: "read"; signal: AbortSignal } | { mode: "write" };

export const requestScope = new AsyncLocalStorage<RequestScope>();
