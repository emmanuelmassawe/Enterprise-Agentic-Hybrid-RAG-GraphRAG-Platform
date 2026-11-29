import type { Role } from "@platform/contracts";

/**
 * AuthProvider port (agent.md §2, §22 #1: managed auth, default Clerk;
 * WorkOS/Auth0 swappable). Domain code depends on this interface only;
 * vendor adapters live behind it. Never trust tenant_id from request
 * bodies or client-supplied headers (agent.md §12.1) — identity comes
 * from the verified JWT only.
 */
export interface Identity {
  userId: string;
  tenantId: string;
  role: Role;
  /** Plan name from policies/plans.yaml, resolved by the gateway. */
  plan?: string;
}

export interface AuthProvider {
  readonly name: string;
  verify(token: string): Promise<Identity>;
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

const ROLES: readonly string[] = ["owner", "admin", "member", "viewer", "reviewer"];

export function normalizeRole(raw: unknown): Role {
  if (typeof raw !== "string") return "member";
  // Clerk org roles look like "org:admin" / "org:member".
  const short = raw.replace(/^org:/, "");
  return (ROLES.includes(short) ? short : "member") as Role;
}
