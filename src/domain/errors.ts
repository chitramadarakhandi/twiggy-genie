/** Structured domain error. Adapters (REST, MCP) translate it to their own error shape. */
export class ToolError extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string,
    public details?: Record<string, unknown>,
    public status = 400,
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint, ...(this.details ? { details: this.details } : {}) };
  }
}
export const notFound = (what: string, hint?: string) => new ToolError("NOT_FOUND", `${what} not found.`, hint, undefined, 404);
