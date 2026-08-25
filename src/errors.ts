export type CareerOpsErrorCode =
  | "AMBIGUOUS_JOB"
  | "EXTERNAL_DATA_PATH_REQUIRED"
  | "EXTERNAL_WORKSPACE_REQUIRED"
  | "GREENHOUSE_FETCH_FAILED"
  | "GREENHOUSE_FORM_FETCH_FAILED"
  | "GREENHOUSE_FORM_UNSUPPORTED"
  | "GREENHOUSE_MANIFEST_INVALID"
  | "GREENHOUSE_PACKET_INELIGIBLE"
  | "GREENHOUSE_CONSENT_INVALID"
  | "GREENHOUSE_CONSENT_EXPIRED"
  | "GREENHOUSE_SUBMISSION_ALREADY_ATTEMPTED"
  | "GREENHOUSE_SUBMISSION_DISABLED"
  | "INPUT_FILE_UNREADABLE"
  | "INVALID_ARGUMENT"
  | "INVALID_URL"
  | "JOB_NOT_FOUND"
  | "LEVER_FETCH_FAILED"
  | "LEDGER_CORRUPT"
  | "PROFILE_REQUIRED"
  | "SOURCE_CONFIG_INVALID"
  | "SOURCE_CONFIG_NOT_FOUND"
  | "USAJOBS_CREDENTIALS_REQUIRED"
  | "USAJOBS_FETCH_FAILED"
  | "URL_CONTENT_UNSUPPORTED"
  | "URL_FETCH_FAILED"
  | "URL_SAFETY_REJECTED"
  | "VALIDATION_ERROR"
  | "WORKSPACE_ERROR";

export class CareerOpsError extends Error {
  public readonly name = "CareerOpsError";

  public constructor(
    public readonly code: CareerOpsErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function isCareerOpsError(error: unknown): error is CareerOpsError {
  return error instanceof CareerOpsError;
}

const SENSITIVE_DETAIL_KEY = /(?:authorization|api[_-]?key|secret|password|credential|cookie|headers?|bearer|token)/iu;

/**
 * Defensive serializer for terminal/JSON errors. Connector code must never put
 * a secret in details, but this prevents a future regression from echoing one.
 * Environment-variable *names* remain useful and are not redacted.
 */
export function redactSensitiveDetails(value: unknown, key = ""): unknown {
  if (SENSITIVE_DETAIL_KEY.test(key) && !/env$/iu.test(key) && !/sourcekey$/iu.test(key)) {
    return "[redacted]";
  }
  if (Array.isArray(value)) return value.map((entry) => redactSensitiveDetails(entry));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
      entryKey,
      redactSensitiveDetails(entryValue, entryKey),
    ]));
  }
  return value;
}

export function errorPayload(error: unknown): Record<string, unknown> {
  if (isCareerOpsError(error)) {
    return {
      error: {
        code: error.code,
        message: error.message,
        details: redactSensitiveDetails(error.details) as Record<string, unknown>,
      },
    };
  }

  return {
    error: {
      code: "UNEXPECTED_ERROR",
      message: "CareerOps could not complete that local operation.",
    },
  };
}
