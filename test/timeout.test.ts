import { afterEach, describe, expect, it, vi } from "vitest";
import { withTimeout } from "../src/timeout";

describe("withTimeout", () => {
  afterEach(() => vi.restoreAllMocks());

  it("clears its timer when the work finishes first", async () => {
    const clear = vi.spyOn(globalThis, "clearTimeout");
    await expect(withTimeout(60_000, async () => "ok")).resolves.toBe("ok");
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("clears its timer when the work fails", async () => {
    const clear = vi.spyOn(globalThis, "clearTimeout");
    await expect(withTimeout(60_000, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("aborts the signal with a TimeoutError", async () => {
    const work = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    await expect(withTimeout(10, work)).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
