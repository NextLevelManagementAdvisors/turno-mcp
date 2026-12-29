import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Set while a code_mode_execute script is behind a request. TurnoClient, the
 * only way out of this server to Turno, then refuses anything but a GET, and
 * the script's deadline aborts the request.
 */
export type RequestScope = { mode: "read"; signal: AbortSignal };

export const requestScope = new AsyncLocalStorage<RequestScope>();
