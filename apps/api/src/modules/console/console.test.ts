import { describe, it, expect, vi } from "vitest";
import { signGatewayMarker } from "@platform/auth";
import { createApiApp } from "../../app.js";
import { createTestDeps, TEST_GATEWAY_SECRET } from "../../testing/deps.js";
import { TENANT_A, USER_A } from "../../testing/fakes.js";
const item = {
  id: "12345678-1234-4234-8234-123456789012",
  kind: "send_email",
  status: "pending" as const,
  createdAt: "2026-11-29T00:00:00.000Z",
};
async function headers(role: string) {
  const requestId = "console-test";
  return {
    "x-request-id": requestId,
    "x-tenant-id": TENANT_A,
    "x-user-id": USER_A,
    "x-role": role,
    "x-plan": "free",
    "x-gateway-marker": await signGatewayMarker(TEST_GATEWAY_SECRET, {
      requestId,
      tenantId: TENANT_A,
      timestamp: Date.now(),
    }),
  };
}
describe("read-only console API permissions", () => {
  it.each(["approvals", "review-queue", "audit"])(
    "owner/admin can read %s without running actions",
    async (view) => {
      for (const role of ["owner", "admin"]) {
        const { deps, world } = createTestDeps();
        const list = vi
          .fn()
          .mockResolvedValue({
            items: [
              { ...item, payload: "PRIVATE-PAYLOAD", meta: "PRIVATE-META" },
            ],
            nextCursor: null,
          });
        vi.spyOn(deps.backend.console, "forTenant").mockReturnValue({ list });
        const response = await createApiApp(deps).request(
          `http://api/v1/${view}?limit=20`,
          { headers: await headers(role) },
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({
          items: [item],
          nextCursor: null,
        });
        expect(list).toHaveBeenCalledWith(view, { limit: 20 });
        expect(world.documents.size).toBe(0);
      }
    },
  );
  it.each(["member", "viewer", "reviewer"])(
    "limits role %s to its explicit view",
    async (role) => {
      for (const view of ["approvals", "review-queue", "audit"]) {
        const { deps } = createTestDeps();
        const store = vi.spyOn(deps.backend.console, "forTenant");
        const response = await createApiApp(deps).request(
          `http://api/v1/${view}`,
          { headers: await headers(role) },
        );
        expect(response.status).toBe(
          role === "reviewer" && view === "review-queue" ? 200 : 403,
        );
        if (response.status === 403) expect(store).not.toHaveBeenCalled();
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    },
  );
  it.each(["limit=0", "limit=51", "limit=2&tenant_id=spoofed", "limit=oops"])(
    "rejects invalid query %s without querying store",
    async (query) => {
      const { deps } = createTestDeps();
      const store = vi.spyOn(deps.backend.console, "forTenant");
      const response = await createApiApp(deps).request(
        `http://api/v1/audit?${query}`,
        { headers: await headers("owner") },
      );
      expect(response.status).toBe(400);
      expect(store).not.toHaveBeenCalled();
    },
  );
  it("does not leak store/SQL errors", async () => {
    const { deps } = createTestDeps();
    vi.spyOn(deps.backend.console, "forTenant").mockImplementation(() => {
      throw new Error("PRIVATE-SQL-URL");
    });
    const response = await createApiApp(deps).request("http://api/v1/audit", {
      headers: await headers("owner"),
    });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("PRIVATE");
  });
  it("exposes no decision or execution route", async () => {
    const { deps } = createTestDeps();
    for (const path of [
      "/v1/approvals/123/decision",
      "/v1/approvals/123/execute",
    ]) {
      expect(
        (
          await createApiApp(deps).request(`http://api${path}`, {
            method: "POST",
            headers: await headers("owner"),
          })
        ).status,
      ).toBe(404);
    }
  });
});
