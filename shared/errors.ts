export function isAbortError(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "AbortError" || error.name === "APIUserAbortError");
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// For server logs only, users get getErrorMessage. An AggregateError's stack leaves out
// its nested errors, so they are appended with their own stacks.
export function getErrorDetails(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const details = error.stack ?? error.message;
  if (!("errors" in error && Array.isArray(error.errors))) {
    return details;
  }
  const nestedErrors = error.errors.map((nestedError, index) => `${index + 1}. ${getErrorDetails(nestedError)}`);
  return `${details}\nNested errors:\n${nestedErrors.join("\n")}`;
}
