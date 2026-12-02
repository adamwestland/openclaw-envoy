/**
 * Phone number handling for Envoy.
 *
 * Some countries have an old mobile form that WhatsApp may still use for a sender:
 * Mexico (+52 and +521), Argentina (+54 and +549) and Brazil (with and without the ninth digit).
 * An Envoy chat must admit and route both forms, or a reply from the other form is dropped.
 */

export type NumberFormRule = {
  /** Country calling code, digits only, for example "52". */
  countryCode: string;
  /** Position in the national number where the extra digits go. */
  insertAt: number;
  /** The extra digits of the long form, for example "1" for Mexico. */
  insert: string;
  /** Length of the national number in the short form. */
  nationalLength: number;
  /** If set, the digit right after the insert position must be one of these. */
  nextDigits?: string[];
};

export const DEFAULT_NUMBER_FORMS: readonly NumberFormRule[] = [
  { countryCode: "52", insertAt: 0, insert: "1", nationalLength: 10 },
  { countryCode: "54", insertAt: 0, insert: "9", nationalLength: 10 },
  // Brazilian mobiles: area code (2 digits), then 9, then 8 digits starting 6-9.
  { countryCode: "55", insertAt: 2, insert: "9", nationalLength: 10, nextDigits: ["6", "7", "8", "9"] },
];

export type NormalizeOptions = {
  /** Country calling codes that may be messaged. Empty or missing means every country. */
  allowedCountryCodes?: readonly string[];
};

/** Turns user or channel input into E.164 ("+" and 8 to 15 digits). Throws on anything else. */
export function normalizeNumber(input: string, options: NormalizeOptions = {}): string {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("Phone number is empty.");

  // A WhatsApp JID ("5215512345678@s.whatsapp.net" or with a ":device" part) carries the number before "@".
  const jid = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(raw);
  let digits: string;
  if (jid) {
    digits = jid[1]!;
  } else {
    if (/[^\d+\s().\-]/.test(raw)) throw new Error(`Phone number has characters that are not digits: ${raw}`);
    const compact = raw.replace(/[\s().\-]/g, "");
    if (compact.startsWith("+")) digits = compact.slice(1);
    else if (compact.startsWith("00")) digits = compact.slice(2);
    else throw new Error(`Phone number needs a country code (start with + or 00): ${raw}`);
    if (!/^\d+$/.test(digits)) throw new Error(`Phone number is not valid: ${raw}`);
  }

  if (digits.length < 8 || digits.length > 15) {
    throw new Error(`Phone number length is not valid (E.164 is 8 to 15 digits): ${raw}`);
  }

  const allowed = options.allowedCountryCodes ?? [];
  if (allowed.length > 0 && !allowed.some((cc) => digits.startsWith(cc))) {
    throw new Error(`Country code is not allowed by the Envoy config: +${digits}`);
  }
  return `+${digits}`;
}

/** Every form of one number that WhatsApp may use. Always includes the number itself. */
export function numberForms(e164: string, rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS): string[] {
  const digits = e164.replace(/^\+/, "");
  const forms = new Set<string>([`+${digits}`]);
  for (const rule of rules) {
    if (!digits.startsWith(rule.countryCode)) continue;
    const national = digits.slice(rule.countryCode.length);
    const { insertAt, insert, nationalLength, nextDigits } = rule;
    const nextOk = (digit: string | undefined) => !nextDigits || (digit !== undefined && nextDigits.includes(digit));

    if (national.length === nationalLength && nextOk(national[insertAt])) {
      forms.add(`+${rule.countryCode}${national.slice(0, insertAt)}${insert}${national.slice(insertAt)}`);
    }
    if (
      national.length === nationalLength + insert.length &&
      national.slice(insertAt, insertAt + insert.length) === insert &&
      nextOk(national[insertAt + insert.length])
    ) {
      forms.add(`+${rule.countryCode}${national.slice(0, insertAt)}${national.slice(insertAt + insert.length)}`);
    }
  }
  return [...forms];
}

/** One stable key for all forms of a number: the shortest form (then the lowest, if two are the same length). */
export function canonicalNumber(e164: string, rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS): string {
  return numberForms(e164, rules).sort((a, b) => a.length - b.length || a.localeCompare(b))[0]!;
}

export function sameNumber(a: string, b: string, rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS): boolean {
  return canonicalNumber(a, rules) === canonicalNumber(b, rules);
}
