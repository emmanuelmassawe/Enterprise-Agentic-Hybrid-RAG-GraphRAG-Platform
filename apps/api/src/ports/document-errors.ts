/** Fixed boundary errors; no provider identifiers, SQL or credentials. */
export class UploadIdentityError extends Error {
  constructor() {
    super("upload user is not provisioned unambiguously for this tenant");
    this.name = "UploadIdentityError";
  }
}

export class EmbeddingSpaceNotProvisionedError extends Error {
  constructor() {
    super("embedding space is not provisioned");
    this.name = "EmbeddingSpaceNotProvisionedError";
  }
}
