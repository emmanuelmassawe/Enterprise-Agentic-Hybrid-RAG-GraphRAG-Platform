import type {
  AgentAnswer,
  DegradedStep,
  AgentToolEvent,
  AgentRunStatus,
  ErrorCode,
  RetrievalRoute,
  AgentStepKind,
} from "@platform/contracts";
import type { AgentUsage, AgentMachine } from "@platform/core";
import type { TenantScope } from "./types.js";

export interface AgentTrace {
  idx: number;
  kind: AgentStepKind;
  state: Exclude<AgentMachine["state"], "done" | "abstain">;
  latencyMs: number;
  /** Only counters/codes — never prompts, evidence or generated text. */
  summary: {
    evidenceCount: number;
    nextState: AgentMachine["state"];
    stopReason?: string;
  };
}
export interface EvidenceStamp {
  chunkId: string;
  versionId: string;
  contentHash: string;
}
export interface MeasuredRunUsage {
  llmCalls: number;
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
  usageEstimated: boolean;
}
export interface RunAccounting {
  usage: MeasuredRunUsage;
  reservedUsage: AgentUsage;
  degraded?: DegradedStep[];
}
export interface ConversationRow {
  id: string;
  title: string | null;
  createdAt: string;
  requestSha256: string;
}
export interface StoredAgentRun {
  id: string;
  conversationId: string;
  requestSha256: string;
  status: AgentRunStatus;
  degraded?: DegradedStep[];
  route: RetrievalRoute | null;
  createdAt: string;
  leaseExpiresAt: string | null;
  errorCode: string | null;
  traces: AgentTrace[];
  toolEvents: AgentToolEvent[];
  guardStats: { tier0Ms: number; tier1Invoked: boolean };
  latencyMs: number | null;
  usage: MeasuredRunUsage;
  result: AgentAnswer | null;
  evidenceState: EvidenceStamp[];
  reservedUsage: AgentUsage | null;
}
export interface ConversationTurn {
  runId: string;
  createdAt: string;
  question: string;
  answer: AgentAnswer;
  evidenceState: EvidenceStamp[];
}
export class ConversationError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly runId?: string,
  ) {
    super(code);
    this.name = "ConversationError";
  }
}
/** All methods enforce BOTH tenant AND conversation ownership (even for admins).
 * Admission is transactional; KV is not a lock and is not the source of truth.
 */
export interface ConversationStore {
  create(input: {
    id: string;
    title: string | null;
    requestSha256: string;
  }): Promise<ConversationRow>;
  get(id: string): Promise<ConversationRow | null>;
  begin(input: {
    id: string;
    conversationId: string;
    userMessageId: string;
    content: string;
    requestSha256: string;
    leaseMs: number;
    maxConcurrentRuns: number;
    maxDepth: number;
    promptVersion: string;
  }): Promise<{ created: boolean; run: StoredAgentRun }>;
  /** Bounded, newest-first completed turns; caller reauthorizes before use. */
  history(conversationId: string, limit: number): Promise<ConversationTurn[]>;
  /** Deletes owned conversations only. Active leases fence deletion. */
  delete(conversationId: string): Promise<void>;
  getRun(id: string): Promise<StoredAgentRun | null>;
  recordStep(runId: string, step: AgentTrace): Promise<void>;
  recordToolEvent(runId: string, event: AgentToolEvent): Promise<void>;
  complete(input: {
    runId: string;
    assistantMessageId: string;
    answer: AgentAnswer;
    evidenceState: EvidenceStamp[];
    usage: MeasuredRunUsage;
    reservedUsage: AgentUsage;
    latencyMs: number;
    guardStats?: { tier0Ms: number; tier1Invoked: boolean };
  }): Promise<void>;
  fail(
    runId: string,
    code: "run_failed" | "cancelled",
    accounting?: RunAccounting,
  ): Promise<void>;
}
export interface ConversationStoreFactory {
  forTenant(scope: TenantScope): ConversationStore;
}
