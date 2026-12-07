/**
 * Thrown when an operation refers to state that has not arrived yet, for example
 * a list or a list element. Remote operations are kept pending and retried;
 * local operations fail with this error.
 */
export class MissingPrerequisiteError extends Error {
  override readonly name = "MissingPrerequisiteError";
}
