import {
  AuthError,
  normalizeRole,
  type AuthProvider,
  type Identity,
} from "./auth-provider.js";

/**
 * Dev-only auth provider for local development and tests. Token format:
 *   dev.<tenantId>.<userId>.<role>
 *
 * INSECURE by design — never enable outside ENVIRONMENT=dev. The gateway
 * refuses to construct it in staging/prod (fail fast, agent.md §17 rule 5).
 */
export class DevAuthProvider implements AuthProvider {
  readonly name = "dev";

  async verify(token: string): Promise<Identity> {
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "dev") {
      throw new AuthError("invalid dev token");
    }
    const [, tenantId, userId, role] = parts as [string, string, string, string];
    if (!tenantId || !userId) throw new AuthError("invalid dev token");
    return { userId, tenantId, role: normalizeRole(role) };
  }
}

export function devToken(
  tenantId: string,
  userId: string,
  role = "member",
): string {
  return `dev.${tenantId}.${userId}.${role}`;
}
