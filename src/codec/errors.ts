import type { ContractError, ErrorCategory } from "../contracts/common.js";

export class DomainError extends Error {
  constructor(
    readonly category: ErrorCategory,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
  toContractError(): ContractError {
    return { category: this.category, code: this.code, message: this.message };
  }
}
export function asContractError(value: unknown): ContractError {
  return value instanceof DomainError
    ? value.toContractError()
    : {
        category: "internal",
        code: "internal.failure",
        message: "The operation could not be completed.",
      };
}
export function requireValue(
  condition: unknown,
  category: ErrorCategory,
  code: string,
  message: string,
): asserts condition {
  if (!condition) throw new DomainError(category, code, message);
}
