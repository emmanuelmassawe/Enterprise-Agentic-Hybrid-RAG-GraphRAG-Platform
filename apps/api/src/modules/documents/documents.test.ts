import { describe, expect, it, vi } from "vitest";
import type {
  DocumentCompleteResponse,
  DocumentDeleteResponse,
  DocumentDetail,
  DocumentInitResponse,
  DocumentListResponse,
} from "@platform/contracts";
import { createApiApp } from "../../app.js";
import { UploadIdentityError, EmbeddingSpaceNotProvisionedError } from "../../ports/index.js";
import { createTestDeps, TEST_GATEWAY_SECRET, testEnv } from "../../testing/deps.js";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  seedDocument,
  seedPdfObject,
  seedTextObject,
} from "../../testing/fakes.js";
import { signGatewayMarker } from "@platform/auth";

/**
 * Flow A/D end to end through the HTTP surface (agent.md §4.5, §11).
 *
 * These tests use the real routes, real use cases and real policy data with
 * fake adapters — so they assert the *contract*, not an implementation detail.
 */

const SHA = "a".repeat(64);

async function headers(role = "admin", tenantId = TENANT_A, requestId = "req_doc") {
  const marker = await signGatewayMarker(TEST_GATEWAY_SECRET, {
    requestId,
    tenantId,
    timestamp: Date.now(),
  });
  return {
    "content-type": "application/json",
    "x-request-id": requestId,
    "x-tenant-id": tenantId,
    "x-user-id": USER_A,
    "x-role": role,
    "x-plan": "free",
    "x-gateway-marker": marker,
  };
}

function setup(env = testEnv()) {
  const test = createTestDeps({ env });
  return { ...test, app: createApiApp(test.deps) };
}

async function initUpload(
  app: ReturnType<typeof createApiApp>,
  body: Record<string, unknown>,
  role = "admin",
  idempotencyKey?: string,
) {
  const h = await headers(role);
  if (idempotencyKey) h["idempotency-key" as keyof typeof h] = idempotencyKey;
  const res = await app.request("http://api/v1/documents", {
    method: "POST",
    headers: h,
    body: JSON.stringify(body),
  });
  return res;
}

describe("POST /v1/documents (flow A.1-A.2)", () => {
  it("creates a pending_upload document and presigns a tenant-scoped R2 key", async () => {
    const { app, world } = setup();
    const res = await initUpload(app, {
      title: "Q3 board pack",
      mimeType: "application/pdf",
      sizeBytes: 2048,
      sha256: SHA,
      visibility: "tenant",
      acl: [],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as DocumentInitResponse;
    expect(body.version).toBe(1);
    expect(body.uploadMethod).toBe("PUT");
    // §6.3 layout: the key is namespaced by tenant AND document AND version.
    expect(body.r2Key).toBe(
      `tenants/${TENANT_A}/documents/${body.documentId}/v1/original.pdf`,
    );
    expect(body.uploadUrl).toContain(encodeURIComponent(body.r2Key).replace(/%2F/g, "/"));
    expect(world.presigned).toHaveLength(1);
    expect(world.presigned[0]?.ttlSeconds).toBe(900);
    // The document exists but is not searchable yet.
    const doc = world.documents.get(body.documentId);
    expect(doc?.row.status).toBe("pending_upload");
    expect(doc?.row.tenantId).toBe(TENANT_A);
    // An embedding space was asserted at request time (§6.1).
    expect(world.embeddingSpaces.size).toBe(1);
    expect(doc?.row.currentVersionId).toBeNull();
  });

  it("returns fixed 403 for missing/ambiguous upload identity and never presigns", async () => {
    const { app, deps, world } = setup();
    const store = deps.backend.documents.forTenant({ tenantId: TENANT_A, userId: USER_A, role: "member", roles: ["member"], plan: "free", requestId: "test" });
    vi.spyOn(store, "createUpload").mockRejectedValue(new UploadIdentityError());
    vi.spyOn(deps.backend.documents, "forTenant").mockReturnValue(store);
    const res = await initUpload(app, { title: "Synthetic", mimeType: "application/pdf", sizeBytes: 100, sha256: SHA }, "member");
    expect(res.status).toBe(403);
    expect((await res.json() as { detail: string }).detail).toBe("upload user is not provisioned for this tenant");
    expect(world.presigned).toHaveLength(0);
    expect(world.documents.size).toBe(0);
  });

  it("returns fixed 503 when global space is unprovisioned without creating upload", async () => {
    const { app, deps, world } = setup();
    vi.spyOn(deps.backend.embeddingSpaces, "ensure").mockRejectedValue(new EmbeddingSpaceNotProvisionedError());
    const res = await initUpload(app, { title: "Synthetic", mimeType: "application/pdf", sizeBytes: 100, sha256: SHA }, "member");
    expect(res.status).toBe(503);
    expect((await res.json() as { detail: string }).detail).toBe("embedding space is not provisioned");
    expect(world.presigned).toHaveLength(0);
    expect(world.documents.size).toBe(0);
  });

  it("rejects a file above the configured upload cap", async () => {
    const { app } = setup();
    const res = await initUpload(app, {
      title: "Huge",
      mimeType: "application/pdf",
      sizeBytes: 52_428_801, // policies/ingestion.yaml parse.maxBytes + 1
      sha256: SHA,
      visibility: "tenant",
      acl: [],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("validation_failed");
  });

  it("rejects a non-PDF mime type (v1 is text PDFs only)", async () => {
    const { app } = setup();
    const res = await app.request("http://api/v1/documents", {
      method: "POST",
      headers: await headers(),
      // Zod rejects the literal before the use case runs — still a 400.
      body: JSON.stringify({
        title: "Scan",
        mimeType: "image/png",
        sizeBytes: 1024,
        sha256: SHA,
        visibility: "tenant",
        acl: [],
      }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a restricted document with no ACL (nobody could read it)", async () => {
    const { app, world } = setup();
    const res = await initUpload(app, {
      title: "Payroll",
      mimeType: "application/pdf",
      sizeBytes: 1024,
      sha256: SHA,
      visibility: "restricted",
      acl: [],
    });
    expect(res.status).toBe(400);
    expect(world.documents.size).toBe(0); // nothing half-created
  });

  it("accepts a restricted document with an ACL and stores the principals", async () => {
    const { app, world } = setup();
    const res = await initUpload(app, {
      title: "Payroll",
      mimeType: "application/pdf",
      sizeBytes: 1024,
      sha256: SHA,
      visibility: "restricted",
      acl: [{ principalType: "user", principalId: USER_A }],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as DocumentInitResponse;
    expect(world.documents.get(body.documentId)?.acl).toEqual([
      { principalType: "user", principalId: USER_A },
    ]);
  });

  it("requires documents:write — a viewer is refused", async () => {
    const { app, world } = setup();
    const res = await initUpload(
      app,
      { title: "x", mimeType: "application/pdf", sizeBytes: 10, sha256: SHA },
      "viewer",
    );
    expect(res.status).toBe(403);
    expect(world.documents.size).toBe(0);
  });

  it("replays the same response for a repeated idempotency key (§17 rule 3)", async () => {
    const { app, world } = setup();
    const body = {
      title: "Idempotent",
      mimeType: "application/pdf",
      sizeBytes: 1024,
      sha256: SHA,
      visibility: "tenant",
      acl: [],
    };
    const first = await initUpload(app, body, "admin", "idem-key-1");
    const second = await initUpload(app, body, "admin", "idem-key-1");
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.clone().json());
    // One document, one presign — the replay did not create a second row.
    expect(world.documents.size).toBe(1);
    expect(world.presigned).toHaveLength(1);
  });
});

describe("POST /v1/documents/{id}/complete (flow A.3-A.4)", () => {
  async function created(app: ReturnType<typeof createApiApp>) {
    const res = await initUpload(app, {
      title: "Contract",
      mimeType: "application/pdf",
      sizeBytes: 2048,
      sha256: SHA,
      visibility: "tenant",
      acl: [],
    });
    return (await res.json()) as DocumentInitResponse;
  }

  it("verifies the object, marks it uploaded and starts the ingestion workflow", async () => {
    const { app, world } = setup();
    const init = await created(app);
    seedPdfObject(world, init.r2Key, 2048);

    const res = await app.request(`http://api/v1/documents/${init.documentId}/complete`, {
      method: "POST",
      headers: await headers(),
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocumentCompleteResponse;
    expect(body.status).toBe("uploaded");
    expect(body.versionId).toBe(init.versionId);
    // Deterministic instance id ⇒ a replay cannot start a second workflow.
    expect(body.workflowInstanceId).toBe(`ingest:${init.versionId}`);
    expect(body.ingestion.status).toBe("queued");
    expect(world.startedWorkflows).toHaveLength(1);
    expect(world.documents.get(init.documentId)?.row.status).toBe("uploaded");
    // Only a HEAD and a 5-byte peek — the Worker never downloads the object.
    expect(world.calls.head).toBe(1);
    expect(world.calls.peek).toBe(1);
  });

  it("409s when the object is not in R2 yet", async () => {
    const { app } = setup();
    const init = await created(app);
    const res = await app.request(`http://api/v1/documents/${init.documentId}/complete`, {
      method: "POST",
      headers: await headers(),
      body: "{}",
    });
    expect(res.status).toBe(409);
  });

  it("422s when the object is not a PDF (magic-byte check, §7.2 stage 2)", async () => {
    const { app, world } = setup();
    const init = await created(app);
    seedTextObject(world, init.r2Key, 64);
    const res = await app.request(`http://api/v1/documents/${init.documentId}/complete`, {
      method: "POST",
      headers: await headers(),
      body: "{}",
    });
    expect(res.status).toBe(400); // mapped to validation_failed by the route
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("validation_failed");
    expect(world.startedWorkflows).toHaveLength(0);
  });

  it("404s for a document belonging to another tenant (§12.3)", async () => {
    const { app, world } = setup();
    const init = await created(app);
    seedPdfObject(world, init.r2Key, 2048);
    const res = await app.request(`http://api/v1/documents/${init.documentId}/complete`, {
      method: "POST",
      headers: await headers("admin", TENANT_B, "req_other"),
      body: "{}",
    });
    expect(res.status).toBe(404);
    expect(world.startedWorkflows).toHaveLength(0);
  });

  it("replays without starting a second workflow", async () => {
    const { app, world } = setup();
    const init = await created(app);
    seedPdfObject(world, init.r2Key, 2048);
    const url = `http://api/v1/documents/${init.documentId}/complete`;
    const first = await app.request(url, { method: "POST", headers: await headers(), body: "{}" });
    expect(first.status).toBe(200);
    const second = await app.request(url, {
      method: "POST",
      headers: await headers("admin", TENANT_A, "req_doc_2"),
      body: "{}",
    });
    expect(second.status).toBe(200);
    // The job row is the source of truth; the replay reuses it.
    expect(world.jobs.size).toBe(1);
    const body = (await second.json()) as DocumentCompleteResponse;
    expect(body.ingestion.jobId).toBeDefined();
  });
});

describe("GET /v1/documents and /v1/documents/{id}", () => {
  it("lists only documents the caller may read", async () => {
    const { app, world } = setup();
    const tenantDoc = await initUpload(app, {
      title: "Visible",
      mimeType: "application/pdf",
      sizeBytes: 10,
      sha256: SHA,
      visibility: "tenant",
      acl: [],
    });
    expect(tenantDoc.status).toBe(201);
    const restricted = await initUpload(app, {
      title: "Hidden",
      mimeType: "application/pdf",
      sizeBytes: 10,
      sha256: SHA,
      visibility: "restricted",
      acl: [{ principalType: "user", principalId: "someone-else" }],
    });
    expect(restricted.status).toBe(201);

    const res = await app.request("http://api/v1/documents", { headers: await headers() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocumentListResponse;
    const titles = body.items.map((i) => i.title);
    expect(titles).toContain("Visible");
    expect(titles).not.toContain("Hidden");
    expect(world.documents.size).toBe(2);
  });

  it("returns detail with ingestion status", async () => {
    const { app, world } = setup();
    const init = (await (
      await initUpload(app, {
        title: "Detail",
        mimeType: "application/pdf",
        sizeBytes: 2048,
        sha256: SHA,
      })
    ).json()) as DocumentInitResponse;
    seedPdfObject(world, init.r2Key, 2048);
    await app.request(`http://api/v1/documents/${init.documentId}/complete`, {
      method: "POST",
      headers: await headers(),
      body: "{}",
    });

    const res = await app.request(`http://api/v1/documents/${init.documentId}`, {
      headers: await headers(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocumentDetail;
    expect(body.id).toBe(init.documentId);
    expect(body.ingestion.status).toBe("queued");
    expect(body.ingestion.stage).toBe("fetch");
  });

  it("reports a missing graph projection without calling the document failed (§7.4)", async () => {
    // The document IS searchable: stages 1-6 finished. Only its Neo4j projection
    // is absent, so it contributes nothing to the graph channel. Saying "failed"
    // here would be the one wrong answer (ADR-0017), and saying nothing would make
    // the gap invisible to whoever is debugging a thin answer.
    const { app, world } = setup();
    const documentId = "22222222-2222-4222-8222-222222222222";
    seedDocument(world, {
      tenantId: TENANT_A,
      documentId,
      versionId: "33333333-3333-4333-8333-333333333333",
      title: "Graph pending",
      status: "ready",
      graphPending: true,
      graphErrorCode: "graph_unavailable",
    });

    const res = await app.request(`http://api/v1/documents/${documentId}`, {
      headers: await headers(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocumentDetail;
    expect(body.status).toBe("ready");
    expect(body.ingestion.graphPending).toBe(true);
    expect(body.ingestion.graphErrorCode).toBe("graph_unavailable");
  });

  it("omits the graph flags once the projection is written", async () => {
    const { app, world } = setup();
    const documentId = "44444444-4444-4444-8444-444444444444";
    seedDocument(world, {
      tenantId: TENANT_A,
      documentId,
      versionId: "55555555-5555-4555-8555-555555555555",
      title: "Graph built",
      status: "ready",
    });

    const res = await app.request(`http://api/v1/documents/${documentId}`, {
      headers: await headers(),
    });
    const body = (await res.json()) as DocumentDetail;
    // `false` is not reported: the healthy case adds nothing to the payload, so a
    // caller can treat presence as "there is a gap to look at".
    expect("graphPending" in body.ingestion).toBe(false);
    expect("graphErrorCode" in body.ingestion).toBe(false);
  });

  it("404s a document that does not exist", async () => {
    const { app } = setup();
    const res = await app.request("http://api/v1/documents/11111111-1111-4111-8111-111111111111", {
      headers: await headers(),
    });
    expect(res.status).toBe(404);
  });
});

describe("DELETE /v1/documents/{id} (flow D)", () => {
  it("soft-deletes, deactivates chunks, bumps corpus_version and writes audit", async () => {
    const { app, world } = setup();
    const init = (await (
      await initUpload(app, {
        title: "ToDelete",
        mimeType: "application/pdf",
        sizeBytes: 10,
        sha256: SHA,
      })
    ).json()) as DocumentInitResponse;

    const res = await app.request(`http://api/v1/documents/${init.documentId}`, {
      method: "DELETE",
      headers: await headers("owner"),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocumentDeleteResponse;
    expect(body.status).toBe("deleted");
    expect(body.corpusVersion).toBe(1);
    // Phase 1 never claims the bytes are gone (§4.5 D: purge is Phase 4).
    expect(body.purge).toBe("not_scheduled");
    expect(world.documents.get(init.documentId)?.row.deletedAt).not.toBeNull();
    // Audit is written synchronously, never queued (§4.6).
    expect(world.audit).toHaveLength(1);
    expect(world.audit[0]?.action).toBe("document.soft_delete");
    expect(world.audit[0]?.targetId).toBe(init.documentId);
    expect(world.published).toHaveLength(0);
  });

  it("refuses a member (documents:delete is owner/admin)", async () => {
    const { app, world } = setup();
    const init = (await (
      await initUpload(app, {
        title: "Protected",
        mimeType: "application/pdf",
        sizeBytes: 10,
        sha256: SHA,
      })
    ).json()) as DocumentInitResponse;
    const res = await app.request(`http://api/v1/documents/${init.documentId}`, {
      method: "DELETE",
      headers: await headers("member"),
    });
    expect(res.status).toBe(403);
    expect(world.documents.get(init.documentId)?.row.deletedAt).toBeNull();
    expect(world.audit).toHaveLength(0);
  });

  it("invalidates the retrieval cache by bumping corpus_version (§8.5)", async () => {
    const { app, world } = setup();
    const first = (await (
      await initUpload(app, { title: "A", mimeType: "application/pdf", sizeBytes: 10, sha256: SHA })
    ).json()) as DocumentInitResponse;
    const second = (await (
      await initUpload(app, { title: "B", mimeType: "application/pdf", sizeBytes: 10, sha256: SHA })
    ).json()) as DocumentInitResponse;

    const r1 = await app.request(`http://api/v1/documents/${first.documentId}`, {
      method: "DELETE",
      headers: await headers("owner", TENANT_A, "req_del_1"),
    });
    const r2 = await app.request(`http://api/v1/documents/${second.documentId}`, {
      method: "DELETE",
      headers: await headers("owner", TENANT_A, "req_del_2"),
    });
    expect(((await r1.json()) as DocumentDeleteResponse).corpusVersion).toBe(1);
    expect(((await r2.json()) as DocumentDeleteResponse).corpusVersion).toBe(2);
    // A third delete of an already-deleted document is a 404, not a bump.
    const r3 = await app.request(`http://api/v1/documents/${first.documentId}`, {
      method: "DELETE",
      headers: await headers("owner", TENANT_A, "req_del_3"),
    });
    expect(r3.status).toBe(404);
    expect(world.corpusVersion.get(TENANT_A)).toBe(2);
  });
});
