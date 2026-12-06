export function secretMatches(provided: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) {
    return !crypto.subtle.timingSafeEqual(b, b);
  }
  return crypto.subtle.timingSafeEqual(a, b);
}

export function isAllowedUser(userId: number, allowList: string): boolean {
  return allowList
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(String(userId));
}
