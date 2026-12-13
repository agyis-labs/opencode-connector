import { RedactionError, redactText } from "../redaction.ts";
import type { RedactionOptions } from "../types.ts";

export function formatSafeCommandError(
  error: unknown,
  redactionOptions?: RedactionOptions,
): string {
  if (error instanceof RedactionError) {
    return error.message;
  }
  const detail = error instanceof Error ? error.message : String(error);
  try {
    return redactText(detail, {
      ...redactionOptions,
      failOnBlocked: false,
    }).value;
  } catch (redactionFailure) {
    const code =
      redactionFailure instanceof RedactionError
        ? redactionFailure.code
        : "REDACTION_FAILURE";
    return `Command failed (error details suppressed by fail-closed redaction: ${code}).`;
  }
}
