import { sql, type Kysely } from "kysely";
import { UploadIdentityError } from "../../../ports/index.js";
import { resolveTenantUser } from "../identity.js";
import type {
  CreateUploadInput,
  CreatedUpload,
  DocumentRow,
  DocumentStore,
  DocumentStoreFactory,
  DocumentVersionRow,
  TenantScope,
} from "../../../ports/index.js";
import type { AuditEntry } from "../../../ports/types.js";
import { withTenant, type TenantDb } from "../tenant.js";
import type { Database } from "../schema.js";

/**
 * Neon document store (agent.md §6.1, §4.5 flow A).
 *
 * Every method runs inside a tenant-pinned transaction; `tenant_id` is taken
 * from the verified scope, never from caller input (§12.1).
 */

function mapDocument(row: Record<string, unknown>): DocumentRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    title: String(row.title),
    mimeType: String(row.mime_type),
    language: String(row.language),
    visibility: row.visibility as DocumentRow["visibility"],
    status: row.status as DocumentRow["status"],
    currentVersionId: (row.current_version_id as string | null) ?? null,
    createdBy: (row.created_by as string | null) ?? null,
    deletedAt: (row.deleted_at as Date | null) ?? null,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
  };
}

function mapVersion(row: Record<string, unknown>): DocumentVersionRow {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    tenantId: String(row.tenant_id),
    version: Number(row.version),
    r2Key: String(row.r2_key),
    sha256: String(row.sha256),
    sizeBytes: Number(row.size_bytes),
    pageCount: (row.page_count as number | null) ?? null,
    status: row.status as DocumentVersionRow["status"],
    isCurrent: Boolean(row.is_current),
    // `row.graph_pending === true` rather than `Boolean(...)`: a database that
    // predates migration 0003 has no such column, and an absent projection flag
    // must read as "not known to be missing", not as a hard error on every read.
    graphPending: row.graph_pending === true,
    graphErrorCode: (row.graph_error_code as string | null) ?? null,
    embeddingSpaceId: (row.embedding_space_id as string | null) ?? null,
  };
}

/** Cursor = base64 of `${created_at_ms}:${id}` (keyset pagination, §11). */
export function encodeCursor(createdAt: Date, id: string): string {
  return btoa(`${createdAt.getTime()}:${id}`);
}

export function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const [ms, id] = atob(cursor).split(":");
    if (!ms || !id) return null;
    return { createdAt: new Date(Number(ms)), id };
  } catch {
    return null;
  }
}

class NeonDocumentStore implements DocumentStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
  ) {}

  private run<T>(fn: (tx: TenantDb) => Promise<T>): Promise<T> {
    return withTenant(this.db, this.scope.tenantId, fn);
  }

  async createUpload(input: CreateUploadInput): Promise<CreatedUpload> {
    return this.run(async (tx) => {
      const owner = await resolveTenantUser(tx, this.scope.tenantId, this.scope.userId);
      if (!owner) throw new UploadIdentityError();
      const document = await tx
        .insertInto("documents")
        .values({
          id: input.documentId,
          tenant_id: this.scope.tenantId,
          title: input.title,
          mime_type: input.mimeType,
          visibility: input.visibility,
          status: "pending_upload",
          created_by: owner,
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();

      const versionRow = await tx
        .insertInto("document_versions")
        .values({
          id: input.versionId,
          document_id: document.id,
          tenant_id: this.scope.tenantId,
          version: input.version,
          r2_key: input.r2Key,
          sha256: input.sha256,
          size_bytes: String(input.sizeBytes),
          status: "pending_upload",
          embedding_space_id: input.embeddingSpaceId,
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();

      if (input.visibility === "restricted" && input.acl.length > 0) {
        await tx
          .insertInto("document_acl")
          .values(
            input.acl.map((a) => ({
              document_id: document.id,
              tenant_id: this.scope.tenantId,
              principal_type: a.principalType,
              principal_id: a.principalId,
            })),
          )
          .execute();
      }

      return {
        documentId: document.id,
        versionId: versionRow.id,
        version: input.version,
        r2Key: input.r2Key,
      };
    });
  }

  async get(
    documentId: string,
  ): Promise<{ document: DocumentRow; version: DocumentVersionRow | null } | null> {
    return this.run(async (tx) => {
      const docRow = await sql<Record<string, unknown>>`
        select * from documents
        where id = ${documentId} and tenant_id = ${this.scope.tenantId}
      `.execute(tx);
      const doc = docRow.rows[0];
      if (!doc) return null;

      const versionRow = await sql<Record<string, unknown>>`
        select * from document_versions
        where tenant_id = ${this.scope.tenantId}
          and (id = ${doc.current_version_id as string | null}
               or (${doc.current_version_id as string | null}::uuid is null
                   and document_id = ${documentId}))
        order by version desc
        limit 1
      `.execute(tx);

      return {
        document: mapDocument(doc),
        version: versionRow.rows[0] ? mapVersion(versionRow.rows[0]) : null,
      };
    });
  }

  async list(query: {
    cursor?: string;
    limit: number;
    status?: string;
    visibility?: string;
    principalKeys: readonly string[];
  }): Promise<{ items: DocumentRow[]; nextCursor: string | null }> {
    return this.run(async (tx) => {
      const cursor = query.cursor ? decodeCursor(query.cursor) : null;
      // ACL filter lives in SQL: tenant-visible docs, or restricted docs with
      // a matching principal (§8.6 — one enforcement point).
      const rows = await sql<Record<string, unknown>>`
        select d.* from documents d
        where d.tenant_id = ${this.scope.tenantId}
          and d.deleted_at is null
          and (${query.status ?? null}::text is null or d.status = ${query.status ?? null})
          and (${query.visibility ?? null}::text is null or d.visibility = ${query.visibility ?? null})
          and (
            d.visibility = 'tenant'
            or exists (
              select 1 from document_acl a
              where a.document_id = d.id
                and a.tenant_id = d.tenant_id
                and (a.principal_type || ':' || a.principal_id) = any(${[...query.principalKeys]})
            )
          )
          and (${cursor ? cursor.createdAt.toISOString() : null}::timestamptz is null
               or (d.created_at, d.id) < (${cursor ? cursor.createdAt.toISOString() : null}::timestamptz, ${cursor?.id ?? ""}))
        order by d.created_at desc, d.id desc
        limit ${query.limit + 1}
      `.execute(tx);

      const items = rows.rows.slice(0, query.limit).map(mapDocument);
      const last = items.at(-1);
      const nextCursor =
        rows.rows.length > query.limit && last ? encodeCursor(last.createdAt, last.id) : null;
      return { items, nextCursor };
    });
  }

  async markUploaded(params: {
    documentId: string;
    versionId: string;
    sizeBytes: number;
    sha256: string;
  }): Promise<void> {
    await this.run(async (tx) => {
      await tx
        .updateTable("document_versions")
        .set({
          status: "uploaded",
          size_bytes: String(params.sizeBytes),
          sha256: params.sha256,
        })
        .where("id", "=", params.versionId)
        .where("tenant_id", "=", this.scope.tenantId)
        .execute();
      await tx
        .updateTable("documents")
        .set({ status: "uploaded", updated_at: new Date() })
        .where("id", "=", params.documentId)
        .where("tenant_id", "=", this.scope.tenantId)
        .execute();
    });
  }

  async softDelete(
    documentId: string,
    audit: AuditEntry,
  ): Promise<{ corpusVersion: number }> {
    return this.run(async (tx) => {
      const deleted = await tx
        .updateTable("documents")
        .set({ status: "deleted", deleted_at: new Date(), updated_at: new Date() })
        .where("id", "=", documentId)
        .where("tenant_id", "=", this.scope.tenantId)
        .where("deleted_at", "is", null)
        .returning(["id"])
        .executeTakeFirst();
      if (!deleted) return { corpusVersion: await this.corpusVersionTx(tx) };

      // Immediately invisible to retrieval (§4.5 D) + deactivate its chunks.
      await tx
        .updateTable("chunks")
        .set({ is_active: false })
        .where("document_id", "=", documentId)
        .where("tenant_id", "=", this.scope.tenantId)
        .execute();
      await tx
        .updateTable("document_versions")
        .set({ status: "deleted", is_current: false })
        .where("document_id", "=", documentId)
        .where("tenant_id", "=", this.scope.tenantId)
        .execute();

      const bumped = await sql<{ corpus_version: string }>`
        update tenants set corpus_version = corpus_version + 1
        where id = ${this.scope.tenantId}
        returning corpus_version
      `.execute(tx);

      // Audit in the SAME transaction (§4.6): a delete is either fully
      // recorded or not performed at all.
      await tx
        .insertInto("audit_log")
        .values({
          tenant_id: this.scope.tenantId,
          actor: audit.actor ?? this.scope.userId,
          action: audit.action,
          target_type: audit.targetType ?? null,
          target_id: audit.targetId ?? null,
          meta: audit.meta ?? {},
        })
        .execute();

      return { corpusVersion: Number(bumped.rows[0]?.corpus_version ?? 0) };
    });
  }

  private async corpusVersionTx(tx: TenantDb): Promise<number> {
    const row = await sql<{ corpus_version: string }>`
      select corpus_version from tenants where id = ${this.scope.tenantId}
    `.execute(tx);
    return Number(row.rows[0]?.corpus_version ?? 0);
  }

  async corpusVersion(): Promise<number> {
    return this.run((tx) => this.corpusVersionTx(tx));
  }
}

export function createNeonDocumentStoreFactory(db: Kysely<Database>): DocumentStoreFactory {
  return { forTenant: (scope) => new NeonDocumentStore(db, scope) };
}
