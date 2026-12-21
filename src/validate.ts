// Pure validation + normalising helpers. No network, no env — easy to unit test.

export const PESTS = ["rats_mice", "wasps", "bed_bugs", "cockroaches", "other"] as const;
export type Pest = (typeof PESTS)[number];

export interface LeadInput {
  name: string;
  email: string;
  phone: string | null; // +44... or null when not given
  postcode: string; // upper case, one space: "N1 9GU"
  pest: Pest;
  message: string | null;
}

export type FieldErrors = Partial<Record<keyof LeadInput | "consent", string>>;

export type ValidationResult =
  | { ok: true; data: LeadInput }
  | { ok: false; errors: FieldErrors };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Outward code (A9, A9A, A99, AA9, AA9A, AA99) + space + inward code (9AA).
const POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}$/;
// UK national number without the leading 0:
// 01/02 landlines (9–10 digits), 03 non-geographic (10), 07 mobiles (10).
const UK_NATIONAL_RE = /^(?:[12]\d{8,9}|3\d{9}|7\d{9})$/;

export function normaliseEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_RE.test(email);
}

/** "n1  9gu" -> "N1 9GU", or null if not a UK postcode. */
export function normalisePostcode(raw: string): string | null {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  if (compact.length < 5) return null;
  const spaced = `${compact.slice(0, -3)} ${compact.slice(-3)}`;
  return POSTCODE_RE.test(spaced) ? spaced : null;
}

/**
 * Accepts 07700 900123, 020 7946 0018, +44 7700 900123, 0044 20 7946 0018,
 * +44 (0)20 7946 0018. Returns E.164 ("+447700900123") or null if invalid.
 */
export function normaliseUkPhone(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-.()]/g, "");
  let national: string;
  if (cleaned.startsWith("+44")) national = cleaned.slice(3);
  else if (cleaned.startsWith("0044")) national = cleaned.slice(4);
  else if (cleaned.startsWith("0")) national = cleaned.slice(1);
  else return null;
  // "+44 (0)20..." leaves a stray 0 after the country code.
  if (national.startsWith("0")) national = national.slice(1);
  return UK_NATIONAL_RE.test(national) ? `+44${national}` : null;
}

/** Page path + UTM from the form. Optional, never an error: just trimmed and capped. */
export function normaliseSource(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 500);
  return s || null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function validateLead(body: Record<string, unknown>): ValidationResult {
  const errors: FieldErrors = {};

  const name = str(body.name).trim();
  if (name.length < 1 || name.length > 80) errors.name = "Please enter your name (up to 80 characters).";

  const email = normaliseEmail(str(body.email));
  if (!isValidEmail(email)) errors.email = "Please enter a valid email address.";

  const phoneRaw = str(body.phone).trim();
  let phone: string | null = null;
  if (phoneRaw) {
    phone = normaliseUkPhone(phoneRaw);
    if (!phone) errors.phone = "Please enter a valid UK phone number.";
  }

  const postcode = normalisePostcode(str(body.postcode));
  if (!postcode) errors.postcode = "Please enter a valid UK postcode.";

  const pest = str(body.pest);
  if (!(PESTS as readonly string[]).includes(pest)) errors.pest = "Please choose a pest from the list.";

  const message = str(body.message).trim();
  if (message.length > 1000) errors.message = "Please keep your message under 1,000 characters.";

  if (body.consent !== true) errors.consent = "Please tick the box so we can contact you.";

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  return {
    ok: true,
    data: {
      name,
      email,
      phone,
      postcode: postcode!,
      pest: pest as Pest,
      message: message || null,
    },
  };
}
