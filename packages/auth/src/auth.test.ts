import { describe, expect, it } from "vitest";
import { DevAuthProvider, devToken } from "./dev.js";
import { normalizeRole } from "./auth-provider.js";
import {
  signGatewayMarker,
  verifyGatewayMarker,
} from "./gateway-marker.js";

describe("DevAuthProvider", () => {
  it("verifies dev tokens", async () => {
    const id = await new DevAuthProvider().verify(
      devToken("t1", "u1", "admin"),
    );
    expect(id).toEqual({ userId: "u1", tenantId: "t1", role: "admin" });
  });

  it("rejects malformed tokens", async () => {
    await expect(new DevAuthProvider().verify("nope")).rejects.toThrow();
  });
});

describe("normalizeRole", () => {
  it("maps Clerk org roles", () => {
    expect(normalizeRole("org:admin")).toBe("admin");
    expect(normalizeRole("org:member")).toBe("member");
    expect(normalizeRole("unknown")).toBe("member");
    expect(normalizeRole(undefined)).toBe("member");
  });
});

describe("gateway marker", () => {
  it("round-trips and rejects tampering/expiry", async () => {
    const secret = "test-secret-0123456789";
    const marker = { requestId: "req_1", tenantId: "t1", timestamp: 1_000_000 };
    const signed = await signGatewayMarker(secret, marker);
    expect(
      await verifyGatewayMarker(secret, signed, {
        requestId: "req_1",
        tenantId: "t1",
      }, 1_000_000),
    ).toBe(true);
    // Wrong tenant.
    expect(
      await verifyGatewayMarker(secret, signed, {
        requestId: "req_1",
        tenantId: "t2",
      }, 1_000_000),
    ).toBe(false);
    // Expired.
    expect(
      await verifyGatewayMarker(secret, signed, {
        requestId: "req_1",
        tenantId: "t1",
      }, 1_000_000 + 61_000),
    ).toBe(false);
    // Wrong secret.
    expect(
      await verifyGatewayMarker("other-secret-0123456789", signed, {
        requestId: "req_1",
        tenantId: "t1",
      }, 1_000_000),
    ).toBe(false);
  });
});
