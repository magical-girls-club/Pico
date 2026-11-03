import { randomUUID } from "node:crypto";
import type { Counter } from "../contracts/common.js";
import { DomainError } from "./errors.js";

export function newId(prefix?: string): string {
  return prefix ? `${prefix}-${randomUUID()}` : randomUUID();
}
export function counter<D extends string = string>(
  value: string | number | bigint,
): Counter<D> {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0))
    throw new DomainError(
      "validation",
      "counter.invalid",
      "Expected an unsigned exact counter.",
    );
  const text = String(value);
  if (text.length > 64 || !/^(0|[1-9][0-9]*)$/.test(text))
    throw new DomainError(
      "validation",
      "counter.invalid",
      "Expected an unsigned decimal counter.",
    );
  return text as Counter<D>;
}
export function nextCounter<D extends string>(value: Counter<D>): Counter<D> {
  return counter<D>(BigInt(counter(value)) + 1n);
}
export function compareCounters(left: string, right: string): number {
  const a = BigInt(counter(left)),
    b = BigInt(counter(right));
  return a < b ? -1 : a > b ? 1 : 0;
}
