/**
 * Structured JSON logger (agent.md §16.2): every line carries request_id,
 * trace_id, tenant_id, user_id, run_id when present so a request is
 * traceable gateway → api → nginx → Python via X-Request-Id propagation.
 *
 * Rules enforced here (agent.md §0.1 rule 5, §12.4):
 * - never log secrets, raw document text, or full prompts;
 * - PII minimization: emails/tokens are redacted by `redactFields`.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
  requestId?: string;
  traceId?: string;
  tenantId?: string;
  userId?: string;
  runId?: string;
  service?: string;
  environment?: string;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(ctx: LogContext): Logger;
}

const SENSITIVE_KEYS = new Set([
  "password",
  "secret",
  "token",
  "api_key",
  "apikey",
  "authorization",
  "cookie",
  "email",
  "prompt",
  "document_text",
  "text",
]);

function redact(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? "[redacted]" : v;
  }
  return out;
}

export function createLogger(
  ctx: LogContext = {},
  sink: (line: string) => void = (l) => console.log(l),
): Logger {
  const emit = (level: LogLevel, msg: string, fields: Record<string, unknown> = {}) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      ...ctx,
      ...redact(fields),
    });
    sink(line);
  };
  return {
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    child: (more) => createLogger({ ...ctx, ...more }, sink),
  };
}
