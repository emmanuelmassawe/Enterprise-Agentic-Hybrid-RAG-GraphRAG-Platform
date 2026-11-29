import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  AuthError,
  normalizeRole,
  type AuthProvider,
  type Identity,
} from "./auth-provider.js";

/**
 * Clerk adapter (agent.md §2: default managed auth). Verifies the JWT
 * against Clerk's JWKS (cached by jose). Tenant mapping:
 * - `tenant_id` custom claim first, then Clerk's `org_id` claim;
 * - role from `role` claim, then `org_role` ("org:admin" style).
 *
 * NOTE: verify claim names against the live Clerk docs for the account's
 * JWT template before prod (agent.md §0.1 rule 7). The mapping is
 * centralized here so a template change is a one-file fix.
 */
export interface ClerkOptions {
  jwksUrl: string;
  issuer: string;
  audience?: string;
}

export class ClerkAuthProvider implements AuthProvider {
  readonly name = "clerk";
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly opts: ClerkOptions) {
    this.jwks = createRemoteJWKSet(new URL(opts.jwksUrl));
  }

  async verify(token: string): Promise<Identity> {
    let payload: Record<string, unknown>;
    try {
      const { payload: p } = await jwtVerify(token, this.jwks, {
        issuer: this.opts.issuer,
        ...(this.opts.audience ? { audience: this.opts.audience } : {}),
      });
      payload = p as Record<string, unknown>;
    } catch {
      throw new AuthError("invalid or expired token");
    }

    const userId = typeof payload.sub === "string" ? payload.sub : "";
    const tenantId =
      (typeof payload.tenant_id === "string" && payload.tenant_id) ||
      (typeof payload.org_id === "string" && payload.org_id) ||
      "";
    if (!userId || !tenantId) {
      throw new AuthError("token missing user or tenant claim");
    }
    const role = normalizeRole(payload.role ?? payload.org_role);
    return { userId, tenantId, role };
  }
}
