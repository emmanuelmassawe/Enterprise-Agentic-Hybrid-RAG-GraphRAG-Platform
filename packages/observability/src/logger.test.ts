import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";

describe("logger", () => {
  it("emits structured JSON with request context", () => {
    const lines: string[] = [];
    const log = createLogger({ requestId: "req_1", tenantId: "t1" }, (l) =>
      lines.push(l),
    );
    log.info("hello", { route: "/healthz" });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.requestId).toBe("req_1");
    expect(parsed.tenantId).toBe("t1");
    expect(parsed.route).toBe("/healthz");
  });

  it("redacts sensitive fields", () => {
    const lines: string[] = [];
    const log = createLogger({}, (l) => lines.push(l));
    log.info("x", { email: "a@b.c", token: "secret", ok: 1 });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.email).toBe("[redacted]");
    expect(parsed.token).toBe("[redacted]");
    expect(parsed.ok).toBe(1);
  });

  it("child loggers inherit and extend context", () => {
    const lines: string[] = [];
    const log = createLogger({ requestId: "r" }, (l) => lines.push(l));
    log.child({ runId: "run_9" }).warn("w");
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.requestId).toBe("r");
    expect(parsed.runId).toBe("run_9");
  });
});
