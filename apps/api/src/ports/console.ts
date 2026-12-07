import type {
  ConsoleView,
  ConsoleQuery,
  ConsoleListResponse,
} from "@platform/contracts";
import type { TenantScope } from "./types.js";
export class ConsoleReadError extends Error {
  constructor(readonly code: "forbidden" | "validation_failed") {
    super(code);
    this.name = "ConsoleReadError";
  }
}
export interface ConsoleStoreFactory {
  forTenant(scope: TenantScope): {
    /** Read-only metadata with strict projection and bounded keyset pagination. */
    list(view: ConsoleView, query: ConsoleQuery): Promise<ConsoleListResponse>;
  };
}
