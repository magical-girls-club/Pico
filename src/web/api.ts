import { fetchWithGetTimeout } from "./fetch-with-get-timeout.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

interface AuthorityStatus {
  authority?: unknown;
}

type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

const authorityHeader = "x-pico-authority";
const expectedAuthorityHeader = "x-pico-expected-authority";
const isWrite = (method: string) =>
  !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
const isAuthEndpoint = (path: string) =>
  /^\/api\/auth\/(?:status|session)(?:\?|$)/.test(path);

function responseError(body: unknown, status: number): HttpError {
  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return new HttpError(
    status,
    typeof record.error === "string"
      ? record.error
      : `Request failed (${status})`,
    typeof record.code === "string" ? record.code : undefined,
  );
}

/** Pins this page to one server authority and permanently fences writes after a change. */
export function createAuthorityApi(fetcher: Fetcher = fetchWithGetTimeout) {
  let pinnedAuthority: string | undefined;
  let frozen = false;
  let handshake: Promise<string> | undefined;

  const readBody = async (response: Response): Promise<unknown> =>
    response.json().catch(() => null);

  const failFrozen = (): never => {
    frozen = true;
    throw new HttpError(
      409,
      "Pico runtime changed. Reload this page before writing.",
      "AUTHORITY_CHANGED",
    );
  };

  const acceptAuthority = (response: Response, body?: unknown): string => {
    const header = response.headers.get(authorityHeader);
    const bodyAuthority =
      body && typeof body === "object"
        ? (body as AuthorityStatus).authority
        : undefined;
    if (
      !header ||
      (typeof bodyAuthority === "string" && bodyAuthority !== header)
    )
      throw new HttpError(
        502,
        "Pico runtime did not provide a valid authority handshake.",
        "AUTHORITY_MISSING",
      );
    if (pinnedAuthority === undefined) pinnedAuthority = header;
    else if (pinnedAuthority !== header) return failFrozen();
    return header;
  };

  const pin = async (): Promise<string> => {
    if (frozen) return failFrozen();
    if (pinnedAuthority) return pinnedAuthority;
    if (!handshake) {
      handshake = (async () => {
        const response = await fetcher("/api/auth/status", {
          headers: { "content-type": "application/json" },
        });
        const body = await readBody(response);
        if (!response.ok) throw responseError(body, response.status);
        const header = response.headers.get(authorityHeader);
        const bodyAuthority =
          body && typeof body === "object"
            ? (body as AuthorityStatus).authority
            : undefined;
        if (
          !header ||
          typeof bodyAuthority !== "string" ||
          bodyAuthority !== header
        )
          throw new HttpError(
            502,
            "Pico runtime did not provide a valid authority handshake.",
            "AUTHORITY_MISSING",
          );
        return acceptAuthority(response);
      })();
    }
    try {
      return await handshake;
    } catch (error) {
      handshake = undefined;
      throw error;
    }
  };

  async function api<T>(
    path: string,
    init?: RequestInit,
    decode?: (value: unknown) => T | null,
  ): Promise<T> {
    if (frozen) return failFrozen();
    const method = init?.method ?? "GET";
    const authority = await pin();
    const headers = new Headers({ "content-type": "application/json" });
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    if (isWrite(method) && !isAuthEndpoint(path))
      headers.set(expectedAuthorityHeader, authority);
    const response = await fetcher(path, { ...init, headers });
    const body = await readBody(response);
    if (response.status === 401 && typeof window !== "undefined")
      window.dispatchEvent(new Event("pico:auth-expired"));
    if (response.status === 409) {
      const record =
        body && typeof body === "object"
          ? (body as Record<string, unknown>)
          : {};
      if (record.code === "AUTHORITY_CHANGED") return failFrozen();
    }
    if (response.ok) acceptAuthority(response);
    else if (response.headers.has(authorityHeader)) acceptAuthority(response);
    if (!response.ok) throw responseError(body, response.status);
    if (!decode) return body as T;
    const decoded = decode(body);
    if (decoded === null) throw new Error("Invalid response");
    return decoded;
  }

  return Object.assign(api, {
    authority: () => pinnedAuthority,
    isFrozen: () => frozen,
  });
}

const client = createAuthorityApi(fetchWithGetTimeout);
export const api = client;
