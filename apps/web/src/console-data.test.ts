import { describe, it, expect, vi } from "vitest";
import { loadConsolePage } from "./console-data";
import { STAGING_GATEWAY } from "./config";
const entry = {
  id: "12345678-1234-4234-8234-123456789012",
  kind: "send_email",
  status: "pending",
  createdAt: "2026-11-29T00:00:00.000Z",
  payload: "PRIVATE-PAYLOAD",
  tenantId: "PRIVATE-TENANT",
};
const signal = () => new AbortController().signal;
describe("console transport security and projection", () => {
  it.each(["approvals", "review-queue", "audit"] as const)(
    "GET %s sends bearer only to fixed gateway and projects metadata",
    async (page) => {
      const request = vi
        .fn()
        .mockResolvedValue(
          Response.json({ items: [entry], nextCursor: "opaque+/=" }),
        );
      const result = await loadConsolePage(
        page,
        async () => "PRIVATE-JWT",
        signal(),
        undefined,
        request,
      );
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      expect(request.mock.calls[0]?.[0]).toBe(
        `${STAGING_GATEWAY}/v1/${page}?limit=20`,
      );
      expect(request.mock.calls[0]?.[1]).toMatchObject({
        method: "GET",
        headers: { Authorization: "Bearer PRIVATE-JWT" },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
    },
  );
  it("encodes cursor as a query value, never a destination", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json({ items: [], nextCursor: null }));
    await loadConsolePage(
      "audit",
      async () => "jwt",
      signal(),
      "https://evil.invalid/?x=1&y=2",
      request,
    );
    expect(request.mock.calls[0]?.[0]).toBe(
      `${STAGING_GATEWAY}/v1/audit?limit=20&cursor=https%3A%2F%2Fevil.invalid%2F%3Fx%3D1%26y%3D2`,
    );
  });
  it.each([401, 403, 429, 500])(
    "does not render raw error body for %s",
    async (status) => {
      const request = vi
        .fn()
        .mockResolvedValue(new Response("PRIVATE-ERROR", { status }));
      const result = await loadConsolePage(
        "audit",
        async () => "jwt",
        signal(),
        undefined,
        request,
      );
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      expect(result.rows).toEqual([]);
    },
  );
  it("rejects malformed and oversized responses without returning contents", async () => {
    for (const body of [
      { items: [entry, { secret: "PRIVATE" }] },
      "PRIVATE".repeat(40000),
    ]) {
      const result = await loadConsolePage(
        "audit",
        async () => "jwt",
        signal(),
        undefined,
        vi.fn().mockResolvedValue(Response.json(body)),
      );
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
    }
  });
  it("cancels pending token acquisition without sending late bearer", async () => {
    const controller = new AbortController();
    const request = vi.fn();
    let finish!: (token: string) => void;
    const token = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const pending = loadConsolePage(
      "audit",
      () => token,
      controller.signal,
      undefined,
      request,
    );
    controller.abort();
    expect((await pending).ok).toBe(false);
    finish("PRIVATE-LATE-TOKEN");
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
  });
  it("does not send request without a session", async () => {
    const request = vi.fn();
    expect(
      (
        await loadConsolePage(
          "documents",
          async () => null,
          signal(),
          undefined,
          request,
        )
      ).ok,
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
});
