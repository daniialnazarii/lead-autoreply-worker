// Email templates (plain, short, British English) + the Resend API call.
import { escapeHtml, pestLabel } from "./html";

export interface EmailContent {
  subject: string;
  html: string;
  text: string;
}

export const PHONE_DISPLAY = "020 0000 0000";

interface Footer {
  businessName: string;
  unsubUrl: string;
}

function wrapHtml(paragraphs: string[], f: Footer): string {
  const body = paragraphs.map((p) => `<p>${p}</p>`).join("\n");
  return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1b1f1d">
${body}
<p>${escapeHtml(f.businessName)}</p>
<p style="font-size:12px;color:#666">You're getting this because you asked us for a quote. <a href="${escapeHtml(f.unsubUrl)}">Unsubscribe</a></p>
</body></html>`;
}

function wrapText(paragraphs: string[], f: Footer): string {
  return `${paragraphs.join("\n\n")}\n\n${f.businessName}\n\nYou're getting this because you asked us for a quote. Unsubscribe: ${f.unsubUrl}\n`;
}

/** Template 1 — instant reply. */
export function instantReply(p: {
  name: string;
  pest: string;
  postcode: string;
  hasPhone: boolean;
  businessName: string;
  unsubUrl: string;
}): EmailContent {
  const pest = pestLabel(p.pest);
  const next = p.hasPhone ? "We'll call you within 1 working day." : "We'll be in touch within 1 working day.";
  const f = { businessName: p.businessName, unsubUrl: p.unsubUrl };
  return {
    subject: replySubject(p.businessName),
    html: wrapHtml(
      [
        `Thanks ${escapeHtml(p.name)}, we've got your request about ${escapeHtml(pest)} in ${escapeHtml(p.postcode)}.`,
        `${next} Urgent? Call <a href="tel:+442000000000">${PHONE_DISPLAY}</a>.`,
      ],
      f,
    ),
    text: wrapText(
      [
        `Thanks ${p.name}, we've got your request about ${pest} in ${p.postcode}.`,
        `${next} Urgent? Call ${PHONE_DISPLAY}.`,
      ],
      f,
    ),
  };
}

/** Subject of the instant reply; follow-ups use "Re: " + this so they thread. */
export function replySubject(businessName: string): string {
  return `We've got your request — ${businessName}`;
}

/** Message-ID we set on the instant reply, e.g. <reply.<lead id>@your-worker.workers.dev>. */
export function replyMessageId(leadId: string, baseUrl: string): string {
  return `<reply.${leadId}@${new URL(baseUrl).hostname}>`;
}

/** Headers that make a follow-up a reply in the same thread as the instant reply. */
export function threadHeaders(replyMessageId: string | null): Record<string, string> {
  return replyMessageId ? { "In-Reply-To": replyMessageId, References: replyMessageId } : {};
}

export const PEST_TIPS: Record<string, string> = {
  rats_mice:
    "Quick tip: block gaps around pipes with wire wool and keep food in sealed containers — a mouse can squeeze through a gap the width of a pencil.",
  wasps:
    "Quick tip: please don't block or spray a wasp nest yourself — it can make them aggressive. Keep nearby doors and windows shut until we've treated it.",
  bed_bugs:
    "Quick tip: wash bedding at 60°C and tumble dry on high heat, and try not to move bedding between rooms — that's how bed bugs spread.",
  cockroaches:
    "Quick tip: clear up crumbs and fix dripping taps overnight — cockroaches need water even more than food.",
  other:
    "Quick tip: jot down when and where you notice activity — it helps us find the cause faster.",
};

/** Templates 2–4. `step` is 1, 2 or 3. */
export function followupEmail(p: {
  step: 1 | 2 | 3;
  name: string;
  pest: string;
  businessName: string;
  unsubUrl: string;
  bookUrl: string;
}): EmailContent {
  const f = { businessName: p.businessName, unsubUrl: p.unsubUrl };
  const hi = `Hi ${p.name},`;
  const hiHtml = `Hi ${escapeHtml(p.name)},`;
  let text: string[];
  let html: string[];
  if (p.step === 1) {
    const line = "Just checking you got our reply — happy to book a visit this week.";
    text = [hi, line];
    html = [hiHtml, escapeHtml(line)];
  } else if (p.step === 2) {
    const tip = PEST_TIPS[p.pest] ?? PEST_TIPS.other!;
    text = [hi, tip, `Reply to this email or book here: ${p.bookUrl}`];
    html = [hiHtml, escapeHtml(tip), `Reply to this email or book here: <a href="${escapeHtml(p.bookUrl)}">${escapeHtml(p.bookUrl)}</a>`];
  } else {
    const line = "Last check-in. If you've sorted it, no worries — we won't email again.";
    text = [hi, line];
    html = [hiHtml, escapeHtml(line)];
  }
  return { subject: `Re: ${replySubject(p.businessName)}`, html: wrapHtml(html, f), text: wrapText(text, f) };
}

export interface SendEmailParams {
  apiKey: string;
  from: string;
  replyTo: string;
  to: string;
  content: EmailContent;
  unsubUrl: string;
  idempotencyKey: string;
  /** e.g. Message-ID on the first email, In-Reply-To/References on follow-ups. */
  extraHeaders?: Record<string, string>;
}

export type SendResult = { ok: true; id: string } | { ok: false; error: string };

/**
 * Sends one email via Resend. Never throws. Error strings contain only the
 * HTTP status and Resend's message — never the API key or request headers.
 */
export async function sendEmail(p: SendEmailParams): Promise<SendResult> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${p.apiKey}`,
        "Content-Type": "application/json",
        // Same key = Resend won't send twice, even if we retry.
        "Idempotency-Key": p.idempotencyKey,
      },
      body: JSON.stringify({
        from: p.from,
        to: [p.to],
        reply_to: p.replyTo,
        subject: p.content.subject,
        html: p.content.html,
        text: p.content.text,
        headers: {
          ...p.extraHeaders,
          // Lets Gmail/Outlook show their own one-click unsubscribe button (RFC 8058).
          "List-Unsubscribe": `<${p.unsubUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok || !data.id) {
      return { ok: false, error: `Resend HTTP ${res.status}: ${data.message ?? "no message"}` };
    }
    return { ok: true, id: data.id };
  } catch (err) {
    return { ok: false, error: `Resend request failed: ${err instanceof Error ? err.message : "unknown error"}` };
  }
}
