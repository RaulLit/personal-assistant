export const MESSAGE_LIMIT = 4096;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Escapes model output and maps the little markdown models tend to emit onto Telegram HTML. */
export function modelTextToHtml(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "<b>$1</b>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
    .replace(/^(\s*)[*-]\s+/gm, "$1• ");
}

/** Converts Telegram-style HTML back to the text the user would have seen, for the plain-text retry. */
export function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Splits text into pieces of at most `limit` UTF-16 units, preferring paragraph, line, then word
 * boundaries. A hard split never lands inside an HTML tag, an entity such as `&amp;`, or a
 * surrogate pair.
 */
export function chunk(text: string, limit: number = MESSAGE_LIMIT): string[] {
  if (limit < 16) throw new Error("chunk limit too small");
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = lastBoundary(window, "\n\n", limit);
    if (cut <= 0) cut = lastBoundary(window, "\n", limit);
    if (cut <= 0) cut = lastBoundary(window, " ", limit);
    if (cut <= 0) cut = safeHardCut(rest, limit);
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  if (rest.length > 0 || out.length === 0) out.push(rest);
  return out;
}

function lastBoundary(window: string, sep: string, limit: number): number {
  const idx = window.lastIndexOf(sep, limit);
  return idx > limit / 4 ? idx : -1;
}

function safeHardCut(text: string, limit: number): number {
  let cut = limit;
  const lt = text.lastIndexOf("<", cut - 1);
  if (lt !== -1 && text.indexOf(">", lt) >= cut) cut = lt;
  const amp = text.lastIndexOf("&", cut - 1);
  if (amp !== -1 && cut - amp <= 8) {
    const semi = text.indexOf(";", amp);
    if (semi !== -1 && semi >= cut) cut = amp;
  }
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return cut > 0 ? cut : limit;
}
