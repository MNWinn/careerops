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
  | "LEDGER_CORRUPT"
  | "PROFILE_REQUIRED"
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

export function errorPayload(error: unknown): Record<string, unknown> {
  if (isCareerOpsError(error)) {
    return {
      error: {
        code: error.code,
        message: error.message,
        details: error.details,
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
