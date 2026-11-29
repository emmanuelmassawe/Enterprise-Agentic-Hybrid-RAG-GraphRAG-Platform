import { ROLES, type Permission, type Role } from "@platform/contracts";

/**
 * RBAC mapping (agent.md §12.1): provider role → permissions, in ONE module.
 *
 * The gateway asserts *who* the caller is; this module decides *what they may
 * do*. Roles come from the gateway-verified identity headers only — never from
 * a request body (§12.1).
 */

const ALL: readonly Permission[] = [
  "documents:read",
  "documents:write",
  "documents:delete",
  "email:send",
  "approvals:decide",
  "review:write",
  "admin:*",
];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: ALL,
  admin: ALL.filter((p) => p !== "admin:*"),
  member: ["documents:read", "documents:write"],
  viewer: ["documents:read"],
  reviewer: ["documents:read", "review:write"],
};

export function permissionsFor(role: string): readonly Permission[] {
  return (ROLES as readonly string[]).includes(role)
    ? ROLE_PERMISSIONS[role as Role]
    : []; // unknown role = no permissions (fail closed)
}

export function hasPermission(role: string, permission: Permission): boolean {
  const granted = permissionsFor(role);
  return granted.includes(permission) || granted.includes("admin:*");
}
