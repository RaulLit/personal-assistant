const STOPWORDS = new Set(
  (
    "a an and are as at be but by can could did do does for from had has have how i if in is it its me my of on or " +
    "please should so that the their them then there they this to was we what when where which who why will with " +
    "would you your about tell remind remember note notes know"
  ).split(" "),
);

/** Turns free text into a safe FTS5 query: prefix-matched words joined by OR. */
export function ftsQuery(text: string, maxTerms = 8): string | null {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  const unique = [...new Set(words)].slice(0, maxTerms);
  return unique.length ? unique.map((w) => `"${w}"*`).join(" OR ") : null;
}
