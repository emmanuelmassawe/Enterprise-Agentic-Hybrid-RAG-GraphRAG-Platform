import {
  ConsoleListResponseSchema,
  DocumentListResponseSchema,
  UsageSummaryResponseSchema,
} from "@platform/contracts";
import { STAGING_GATEWAY } from "./config";
import { sessionToken } from "./smoke";
export const CONSOLE_VIEWS = [
  "documents",
  "usage",
  "approvals",
  "review-queue",
  "audit",
] as const;
export type ConsolePage = (typeof CONSOLE_VIEWS)[number];
export interface ConsoleResult {
  ok: boolean;
  message: string;
  columns: string[];
  rows: string[][];
  nextCursor: string | null;
}
const failure = (message: string): ConsoleResult => ({
  ok: false,
  message,
  columns: [],
  rows: [],
  nextCursor: null,
});
/** Bounded data, never raw error bodies/identities/payloads. No persistence. */
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("empty response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 262144) {
        await reader.cancel();
        throw new Error("response too large");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}
export async function loadConsolePage(
  page: ConsolePage,
  getToken: () => Promise<string | null>,
  signal: AbortSignal,
  cursor?: string,
  request: typeof fetch = fetch,
): Promise<ConsoleResult> {
  try {
    if (!CONSOLE_VIEWS.includes(page)) return failure("Unknown console page.");
    const token = await sessionToken(getToken, signal);
    if (signal.aborted) return failure("Read cancelled or timed out.");
    if (!token) return failure("Sign in again before reading console data.");
    const query =
      page === "usage"
        ? ""
        : `?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const response = await request(`${STAGING_GATEWAY}/v1/${page}${query}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok)
      return failure(
        response.status === 403
          ? "Access denied. Console pages require the appropriate server-controlled role and provisioned tenant user."
          : `Console read returned HTTP ${response.status}. Raw diagnostics hidden.`,
      );
    const raw = await boundedJson(response);
    if (signal.aborted) return failure("Read cancelled or timed out.");
    if (page === "documents") {
      const data = DocumentListResponseSchema.parse(raw);
      if (data.items.length > 50) throw new Error("too many items");
      return {
        ok: true,
        message:
          "Document metadata only. No upload, deletion or ingestion started.",
        columns: ["Title", "Status", "Visibility", "Bytes"],
        rows: data.items.map((d) => [
          d.title,
          d.status,
          d.visibility,
          String(d.sizeBytes),
        ]),
        nextCursor: data.nextCursor,
      };
    }
    if (page === "usage") {
      const data = UsageSummaryResponseSchema.parse(raw);
      return {
        ok: true,
        message:
          "Recorded ledger totals only; not an invoice, budget guarantee or billing cap.",
        columns: ["Metric", "Value"],
        rows: [
          ["Recorded cost (micro USD)", String(data.totalCostMicroUsd)],
          ["Events", String(data.totalEvents)],
          ["Documents", String(data.storage.documents)],
          ["Active chunks", String(data.storage.activeChunks)],
          ["Storage bytes (estimate)", String(data.storage.bytesUsed)],
        ],
        nextCursor: null,
      };
    }
    const data = ConsoleListResponseSchema.parse(raw);
    return {
      ok: true,
      message:
        "Metadata only. Approval payloads, decisions and execution are not enabled.",
      columns: ["Record ID", "Kind", "Status", "Created", "Tier"],
      rows: data.items.map((d) => [
        d.id,
        d.kind,
        d.status,
        d.createdAt,
        d.tier ?? "—",
      ]),
      nextCursor: data.nextCursor,
    };
  } catch {
    return failure(
      signal.aborted
        ? "Read cancelled or timed out."
        : "Console read unavailable or invalid response. Raw diagnostics hidden.",
    );
  }
}
