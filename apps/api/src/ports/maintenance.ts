import type { TenantScope } from "./types.js";
export interface MaintenanceResult {
  expired: number;
  runs: number;
  messages: number;
  guards: number;
  conversations: number;
}
export interface MaintenanceStoreFactory {
  forTenant(scope: TenantScope): {
    /** Tenant-local bounded transaction; billing/audit ledgers are never pruned. */
    sweep(input: {
      before: string;
      batchSize: number;
    }): Promise<MaintenanceResult>;
  };
}
