/**
 * Runs `fn` with a signal that aborts after `ms`. Use instead of AbortSignal.timeout: its timer can't be
 * cleared, and a pending timer keeps the Durable Object awake until it fires.
 */
export async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`Timed out after ${ms} ms`, "TimeoutError")), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
