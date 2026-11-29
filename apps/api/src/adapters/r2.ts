import { AwsClient } from "aws4fetch";
import type { ObjectStore, PresignedUpload } from "../ports/index.js";

/**
 * R2 over the S3 API (agent.md §6.3, §12.3 rule 6).
 *
 * Uploads go browser → R2 directly: the Worker only *presigns* a PUT for one
 * exact key and never buffers document bytes (§17 anti-patterns). Presigned
 * URLs are short-lived (default 15 min) and scoped to a single key.
 */

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** S3 endpoint: https://{accountId}.r2.cloudflarestorage.com */
  endpoint?: string;
}

export class R2ObjectStore implements ObjectStore {
  private readonly aws: AwsClient;
  private readonly endpoint: string;
  private readonly bucket: string;

  constructor(config: R2Config) {
    this.aws = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: "s3",
      region: "auto",
    });
    this.endpoint = config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`;
    this.bucket = config.bucket;
  }

  private url(key: string): string {
    return `${this.endpoint}/${this.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  async presignPut(params: {
    key: string;
    contentType: string;
    sha256Hex: string;
    ttlSeconds: number;
  }): Promise<PresignedUpload> {
    // Signature goes in the query string so the browser can PUT with only the
    // content-type header (no AWS credentials in the client, §12.3 rule 6).
    const signed = await this.aws.sign(
      new Request(this.url(params.key), {
        method: "PUT",
        headers: { "content-type": params.contentType },
      }),
      {
        aws: { signQuery: true },
        headers: { "x-amz-expires": String(params.ttlSeconds) },
      },
    );

    return {
      url: signed.url,
      method: "PUT",
      // Exactly the headers that were signed: the client must not add or drop
      // any of them or R2 rejects the upload with SignatureDoesNotMatch.
      headers: { "content-type": params.contentType },
      expiresAt: new Date(Date.now() + params.ttlSeconds * 1000).toISOString(),
    };
  }

  async head(key: string): Promise<{
    exists: boolean;
    sizeBytes: number;
    etag: string | null;
    contentType: string | null;
  }> {
    const res = await this.aws.fetch(new Request(this.url(key), { method: "HEAD" }));
    if (res.status === 404) return { exists: false, sizeBytes: 0, etag: null, contentType: null };
    if (!res.ok) throw new Error(`r2 head failed: ${res.status}`);
    return {
      exists: true,
      sizeBytes: Number(res.headers.get("content-length") ?? 0),
      etag: res.headers.get("etag"),
      contentType: res.headers.get("content-type"),
    };
  }

  /** Range GET for the first bytes only — never download a whole PDF (§12.4). */
  async peek(key: string, bytes: number): Promise<Uint8Array | null> {
    const res = await this.aws.fetch(
      new Request(this.url(key), { headers: { range: `bytes=0-${Math.max(0, bytes - 1)}` } }),
    );
    if (res.status === 404) return null;
    if (!res.ok && res.status !== 206) throw new Error(`r2 range get failed: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** `%PDF-` magic check (§12.4): reject non-PDF uploads before ingestion. */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  const magic = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
  return magic.every((b, i) => bytes[i] === b);
}
