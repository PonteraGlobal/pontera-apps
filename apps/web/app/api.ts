export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

export async function api<T>(path: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const m = res.status === 401 ? unauthorisedText(path)
      : res.status === 429 ? 'Too many tries. Please wait a few minutes and try again.'
      : res.status === 423 ? 'Locked for now. Please try again later.'
      : typeof data.message === 'string' ? data.message : Array.isArray(data.message) ? data.message.join('; ') : 'Something went wrong. Please try again.';
    throw new ApiError(res.status, data.reasons ? `${m}: ${(data.reasons as string[]).join('; ')}` : m);
  }
  return data as T;
}

/** A 401 means different things at different steps, so say which one failed. */
function unauthorisedText(path: string): string {
  if (path.includes('/auth/otp/verify')) return 'That text-message code is not right, or it has expired. Request a new code, wait for the newest text, and type that one.';
  if (path.includes('/auth/mfa/verify')) return 'That authenticator code is not right. It changes every 30 seconds: wait for a new one and type it straight away.';
  if (path.includes('/auth/pin')) return 'That PIN is not right.';
  return 'Your session has ended or you are not signed in. Please sign in again.';
}
