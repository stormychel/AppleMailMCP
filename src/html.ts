//
//  html.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    // One pass, so '&amp;' is never expanded early and re-read as the start of
    // another entity: '&amp;lt;' must stay '&lt;', not become '<'.
    // fromCodePoint, not fromCharCode, or astral entities like &#128512; garble.
    .replace(
      /&(nbsp|amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi,
      (match, token: string) => decodeEntity(token) ?? match,
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntity(token: string): string | null {
  const named = NAMED_ENTITIES[token.toLowerCase()];
  if (named !== undefined) {
    return named;
  }
  const code = token.startsWith("#x") || token.startsWith("#X")
    ? parseInt(token.slice(2), 16)
    : Number(token.slice(1));
  // Lone surrogates and out-of-range values would throw out of fromCodePoint.
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return null;
  }
  return String.fromCodePoint(code);
}
