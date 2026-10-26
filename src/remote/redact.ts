//
//  redact.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//
//  Deterministic output filter. It errs towards masking: a lost digit string
//  costs a follow-up question, a leaked login code costs an account. Applied
//  to every raw tool result before it leaves the gateway.
//
//  Credential links and long opaque URLs become "[link removed]". That is the
//  stripping Mail links / Messages links turn off for message tools. The
//  toggle path shields the kept URLs and then calls redact(), so codes, IBANs
//  and card numbers are still removed. With the toggle off, this file is the
//  whole filter. See src/link-expose.ts.
//

export type RedactionCounts = Record<"otp" | "link" | "iban" | "card", number>;

// Words that put a nearby number in "this is a login code" territory. Dutch
// included because half the mail on this machine is Dutch.
const CODE_WORDS =
  "code|codes|otp|passcode|pin|verification|verify|2fa|mfa|one[- ]time|security|login|log[- ]in|sign[- ]in|authenticat\\w*|confirmation|verificatie\\w*|beveiligingscode|inlogcode|toegangscode";

// A code is 4–8 digits, optionally split by one space or dash ("123 456",
// "G-123456" keeps its prefix and loses the digits).
const CODE = "\\d{3,4}[ -]?\\d{1,4}|\\d{4,8}";

// Built per call. Module-level /g regexes share lastIndex and race when two
// tool results are redacted at once.
function patterns(): {
  otpAfter: RegExp;
  otpBefore: RegExp;
  url: RegExp;
  uuid: RegExp;
  iban: RegExp;
  card: RegExp;
} {
  return {
    otpAfter: new RegExp(`(\\b(?:${CODE_WORDS})\\b[^\\n\\d]{0,40}?)\\b(${CODE})\\b`, "gi"),
    otpBefore: new RegExp(`\\b(${CODE})\\b(?=[^\\n\\d]{0,40}?\\b(?:${CODE_WORDS})\\b)`, "gi"),
    url: /\bhttps?:\/\/[^\s<>()"'`]+/gi,
    uuid: /\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b/g,
    // Candidate only. A hit is redacted after the country length and mod-97 check.
    iban: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g,
    card: /\b\d(?:[ -]?\d){12,18}\b/g,
  };
}

// ISO 13616 IBAN lengths. A candidate whose country is missing, or whose
// compact length disagrees, is not an IBAN. That rejects the 12-character
// tails of uppercase UUIDs, which the old pattern treated as word-bounded.
const IBAN_LENGTH: Record<string, number> = {
  AL: 28, AD: 24, AT: 20, AZ: 28, BH: 22, BY: 28, BE: 16, BA: 20, BR: 29,
  BG: 22, CR: 22, HR: 21, CY: 28, CZ: 24, DK: 18, DO: 28, TL: 23, EG: 29,
  SV: 28, EE: 20, FO: 18, FI: 18, FR: 27, GE: 22, DE: 22, GI: 23, GR: 27,
  GL: 18, GT: 28, HU: 28, IS: 26, IQ: 23, IE: 22, IL: 23, IT: 27, JO: 30,
  KZ: 20, XK: 20, KW: 30, LV: 21, LB: 28, LI: 21, LT: 20, LU: 20, MT: 31,
  MR: 27, MU: 30, MC: 27, MD: 24, ME: 22, NL: 18, MK: 19, NO: 15, PK: 24,
  PS: 29, PL: 28, PT: 25, QA: 29, RO: 24, LC: 32, SM: 27, ST: 25, SA: 24,
  RS: 22, SC: 31, SK: 24, SI: 19, ES: 24, SE: 24, CH: 21, TN: 24, TR: 26,
  UA: 29, AE: 23, GB: 22, VA: 22, VG: 24,
};

function ibanChecksumOk(compact: string): boolean {
  const rearranged = `${compact.slice(4)}${compact.slice(0, 4)}`;
  let remainder = 0;
  for (const ch of rearranged) {
    const chunk = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of chunk) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder === 1;
}

export function isIban(candidate: string): boolean {
  const compact = candidate.replace(/ /g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(compact)) return false;
  const expected = IBAN_LENGTH[compact.slice(0, 2)];
  if (expected === undefined || compact.length !== expected) return false;
  return ibanChecksumOk(compact);
}

function shieldUuids(text: string, uuid: RegExp): { text: string; uuids: string[] } {
  const uuids: string[] = [];
  const shielded = text.replace(uuid, (match) => {
    const token = `\uE000U${uuids.length}\uE001`;
    uuids.push(match);
    return token;
  });
  return { text: shielded, uuids };
}

function restoreUuids(text: string, uuids: string[]): string {
  return text.replace(/\uE000U(\d+)\uE001/g, (match, index: string) => uuids[Number(index)] ?? match);
}

// Links that act as a credential: resets, magic links, verification and
// anything carrying a long opaque token.
const CREDENTIAL_LINK =
  /reset|passw|verif|confirm|magic|token|auth|login|signin|sign-in|activate|otp|invite|unsubscribe|session|key=|code=/i;
const OPAQUE_TOKEN = /[A-Za-z0-9_-]{24,}/;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function emptyCounts(): RedactionCounts {
  return { otp: 0, link: 0, iban: 0, card: 0 };
}

export function redact(text: string): { text: string; counts: RedactionCounts } {
  const counts = emptyCounts();
  const { otpAfter, otpBefore, url, uuid, iban, card } = patterns();
  let out = text;

  // Links first, so digits inside a URL are not counted twice.
  out = out.replace(url, (found) => {
    if (CREDENTIAL_LINK.test(found) || OPAQUE_TOKEN.test(found)) {
      counts.link++;
      return "[link removed]";
    }
    return found;
  });

  // Lift UUID-shaped strings out before IBAN/card/code scans. Hyphens are
  // word boundaries, so an uppercase reminder id's last segment used to match
  // the IBAN candidate and become "[IBAN removed]".
  const shielded = shieldUuids(out, uuid);
  out = shielded.text;

  out = out.replace(card, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length >= 13 && luhn(digits)) {
      counts.card++;
      return "[card number removed]";
    }
    return match;
  });

  out = out.replace(iban, (match) => {
    if (!isIban(match)) return match;
    counts.iban++;
    return "[IBAN removed]";
  });

  out = out.replace(otpAfter, (_m, lead: string) => {
    counts.otp++;
    return `${lead}[code removed]`;
  });
  out = out.replace(otpBefore, () => {
    counts.otp++;
    return "[code removed]";
  });

  return { text: restoreUuids(out, shielded.uuids), counts };
}

function addCounts(into: RedactionCounts, extra: RedactionCounts): void {
  into.otp += extra.otp;
  into.link += extra.link;
  into.iban += extra.iban;
  into.card += extra.card;
}

function walkStrings(value: unknown, redactString: (s: string) => string): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((item) => walkStrings(item, redactString));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = walkStrings(item, redactString);
    }
    return out;
  }
  return value;
}

/**
 * Redact text the remote agent will actually read. Binary blobs are left
 * alone so a base64 attachment is not mistaken for an IBAN.
 */
export function redactToolResult(result: unknown): { result: unknown; counts: RedactionCounts } {
  const counts = emptyCounts();
  const redactString = (s: string) => {
    const filtered = redact(s);
    addCounts(counts, filtered.counts);
    return filtered.text;
  };

  if (typeof result === "string") {
    return { result: redactString(result), counts };
  }
  if (!result || typeof result !== "object") {
    return { result, counts };
  }

  const copy: Record<string, unknown> = { ...(result as Record<string, unknown>) };
  if (Array.isArray(copy.content)) {
    copy.content = copy.content.map((item) => {
      if (!item || typeof item !== "object") return item;
      const obj: Record<string, unknown> = { ...(item as Record<string, unknown>) };
      if (typeof obj.text === "string") obj.text = redactString(obj.text);
      if (obj.resource && typeof obj.resource === "object") {
        const resource: Record<string, unknown> = { ...(obj.resource as Record<string, unknown>) };
        if (typeof resource.text === "string") resource.text = redactString(resource.text);
        obj.resource = resource;
      }
      return obj;
    });
  }
  if (copy.structuredContent && typeof copy.structuredContent === "object") {
    copy.structuredContent = walkStrings(copy.structuredContent, redactString);
  }
  return { result: copy, counts };
}
