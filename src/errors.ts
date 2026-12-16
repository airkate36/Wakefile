export const ERROR_CODES = [
  "SESSION_IDENTITY_LOCKED",
  "SESSION_NOT_LOCKED",
  "IDENTITY_NOT_FOUND",
  "IDENTITY_INVALID",
  "ANCHOR_UNAVAILABLE",
  "ANCHOR_IDENTITY_MISSING",
  "ANCHOR_IDENTITY_CONFLICT",
  "PENDING_INVALID",
  "STATE_IO_ERROR",
  "IDENTITY_MISSING",
  "IDENTITY_ID_CONFLICT",
  "PATH_OUTSIDE_IDENTITY",
  "PROVIDER_UNTRUSTED",
  "PROVIDER_TIMEOUT",
  "ISOLATION_UNSUPPORTED",
  "PERSONA_OVER_BUDGET",
  "PERSONA_UNREFERENCED_FILES",
  "PERSONA_CHANGED",
  "PERSONA_PACK_EXISTS",
  "PERSONA_PACK_NOT_FOUND",
  "PERSONA_PACK_IN_USE",
  "DEFINITION_VERSION_CONFLICT",
  "DEFINITION_VERSION_NOT_FOUND",
  "DEFINITION_INVALID",
  "DEFINITION_OVER_BUDGET",
  "DIGEST_MISMATCH",
  "PROVIDER_ERROR",
  "PROVIDER_DEFAULT_MISSING",
  "SCHEMA_INVALID",
  "MANIFEST_MISMATCH",
  "SESSION_STATE_CORRUPT",
  "INVALID_ARGS",
  "ARCHIVE_UNAVAILABLE",
  "ARCHIVE_FAILED",
  "IDENTITY_IN_USE",
  "IDENTITY_DELETE_CONFIRM_MISMATCH",
  "IDENTITY_RESTORE_NOT_FOUND",
  "IDENTITY_RESTORE_INVALID",
  "IDENTITY_RESTORE_CONFLICT",
  "NOT_IMPLEMENTED"
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class AgentIdentityError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AgentIdentityError";
    this.code = code;
    this.details = details;
  }
}

export function isAgentIdentityError(value: unknown): value is AgentIdentityError {
  return value instanceof AgentIdentityError;
}
