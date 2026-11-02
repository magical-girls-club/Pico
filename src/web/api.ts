import { fetchWithGetTimeout } from './fetch-with-get-timeout.js';

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

export async function api<T>(path: string, init?: RequestInit, decode?: (value: unknown) => T | null): Promise<T> {
  const response = await fetchWithGetTimeout(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('pico:auth-expired'));
    const message = body && typeof body === 'object' && 'error' in body ? String(body.error) : `Request failed (${response.status})`;
    throw new HttpError(response.status, message);
  }
  if (!decode) return body as T;
  const decoded = decode(body);
  if (decoded === null) throw new Error('Invalid response');
  return decoded;
}
