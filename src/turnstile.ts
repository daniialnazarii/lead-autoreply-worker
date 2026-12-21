// Server-side check of the Cloudflare Turnstile token sent by the form.
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * pass        — Cloudflare says human.
 * fail        — Cloudflare says no (bad/expired/reused token): reject the form.
 * unreachable — we couldn't ask (network error, non-200): save as unverified.
 */
export type TurnstileOutcome = "pass" | "fail" | "unreachable";

export async function verifyTurnstile(
  token: string,
  secret: string,
  ip?: string | null,
): Promise<TurnstileOutcome> {
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);

  let res: Response;
  try {
    res = await fetch(SITEVERIFY_URL, { method: "POST", body: form });
  } catch (err) {
    console.error("Turnstile unreachable:", err instanceof Error ? err.message : "unknown error");
    return "unreachable";
  }
  if (!res.ok) {
    console.error(`Turnstile unreachable: HTTP ${res.status}`);
    return "unreachable";
  }
  try {
    const data = (await res.json()) as { success?: boolean };
    return data.success === true ? "pass" : "fail";
  } catch {
    console.error("Turnstile unreachable: response was not JSON");
    return "unreachable";
  }
}
