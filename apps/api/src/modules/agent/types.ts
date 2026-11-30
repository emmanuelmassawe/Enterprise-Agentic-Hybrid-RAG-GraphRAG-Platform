import type { AgentTools } from "./tools.js";
import type { AgentPolicy } from "@platform/config";
import type {
  Citation,
  DegradedStep,
  RetrievalRoute,
} from "@platform/contracts";
import type { Guard, GuardPolicy, GuardStage } from "@platform/guardrails";
import type { StepEstimate } from "@platform/core";
import type {
  HydratedChunk,
  LlmProvider,
  PriceBook,
  TenantScope,
} from "../../ports/index.js";
import type { AgentTrace } from "../../ports/conversations.js";
export type { AgentTrace } from "../../ports/conversations.js";
import type { RequestMeter } from "../metering/meter.js";

export interface AgentEvidence {
  chunks: HydratedChunk[];
  degraded: DegradedStep[];
  /** Only a calibrated rerank score, NEVER fused RRF mass or listwise rank. */
  calibratedScore?: number;
}
export interface AgentRetrieval {
  /** Optional optimization: guarded user-query embedding, never tool dispatch.
   * Shares per-run reservations/metering and failed/successful results with search.
   */
  prepareQuery?(params: {
    query: string;
    signal: AbortSignal;
    reserve: (estimate: StepEstimate) => void;
  }): Promise<void>;
  /** Drain bounded provider accounting after cancellation, before event flush. */
  settlePaidCalls(): Promise<void>;
  /** All paid subcalls MUST reserve before I/O. No invisible retries. */
  retrieve(params: {
    query: string;
    filters?: { documentIds: string[] };
    /** Set by application plan policy, never from model arguments. */
    allowGraph?: boolean;
    route: RetrievalRoute;
    signal: AbortSignal;
    reserve: (estimate: StepEstimate) => void;
  }): Promise<AgentEvidence>;
  /** Re-hydrate with current tenant/ACL/active/quarantine filters, no model I/O. */
  reauthorize(
    citations: readonly Citation[],
    signal: AbortSignal,
  ): Promise<HydratedChunk[]>;
}
export interface ReadOnlyAgentDeps {
  scope: TenantScope;
  runId: string;
  policy: AgentPolicy;
  llm: LlmProvider;
  prices: PriceBook;
  meter: RequestMeter;
  retrieval: AgentRetrieval;
  tools: AgentTools;
  safety: {
    policies: readonly GuardPolicy[];
    guards: readonly Guard[];
    /** Risk/sampling choice made by application policy, not model output. */
    selectedExpensiveIds: (
      stage: GuardStage,
      flagged: boolean,
    ) => ReadonlySet<string>;
  };
  /** Required durable metadata sink; a rejected write prevents publication. */
  recordStep: (step: AgentTrace) => Promise<void>;
  now?: () => number;
  randomToken?: (chars: number) => string;
  signal?: AbortSignal;
}
