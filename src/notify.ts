// Background work after a new lead is saved (runs inside ctx.waitUntil).
// Order: customer email first, then ONE owner alert that includes the email result.
// Never throws: every failure is logged (without secrets) and reported to the owner where possible.
import { markSent, recordReply, type LeadRow } from "./db";
import { instantReply, replyMessageId, sendEmail } from "./email";
import { syncLeads } from "./sheet";
import { sendLeadAlert, type ReplyStatus } from "./telegram";

export type SavedLead = Pick<
  LeadRow,
  "id" | "name" | "email" | "phone" | "postcode" | "pest" | "message" | "source" | "status" | "verified"
> & { unsubToken: string };

export function unsubUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/unsubscribe?t=${encodeURIComponent(token)}`;
}

export async function notifyNewLead(env: Env, lead: SavedLead, baseUrl: string): Promise<void> {
  // 1. Instant reply — only for verified leads.
  let reply: ReplyStatus;
  if (lead.verified === 0) {
    reply = { kind: "skipped_unverified" };
  } else {
    const url = unsubUrl(baseUrl, lead.unsubToken);
    const messageId = replyMessageId(lead.id, baseUrl);
    const result = await sendEmail({
      apiKey: env.RESEND_API_KEY,
      from: env.FROM_EMAIL,
      replyTo: env.REPLY_TO,
      to: lead.email,
      content: instantReply({
        name: lead.name,
        pest: lead.pest,
        postcode: lead.postcode,
        hasPhone: lead.phone !== null,
        businessName: env.BUSINESS_NAME,
        unsubUrl: url,
      }),
      unsubUrl: url,
      idempotencyKey: `reply-${lead.id}`,
      // Our own Message-ID, so follow-ups can reply to it (Resend's returned id is NOT this header).
      extraHeaders: { "Message-ID": messageId },
    });
    if (result.ok) {
      reply = { kind: "sent" };
      try {
        await recordReply(env.DB, lead.id, new Date().toISOString(), result.id, messageId);
      } catch (err) {
        console.error(`Could not record reply for lead ${lead.id}:`, err instanceof Error ? err.message : err);
      }
    } else {
      console.error(`Instant reply failed for lead ${lead.id}: ${result.error}`);
      reply = { kind: "failed", reason: result.error };
    }
  }

  // 2. Owner alert (includes the email result, so a failure is never silent).
  const alert = await sendLeadAlert(env.TELEGRAM_TOKEN, env.OWNER_CHAT_ID, lead, reply);
  if (alert.ok) {
    await safeMark(env, lead.id, "owner_alerted_at");
  } else {
    console.error(`Owner alert failed for lead ${lead.id}: ${alert.error}`);
  }

  // 3. Mirror to the sheet last, so the row already shows "reply sent" etc.
  await syncLeads(env, [lead.id]);
}

async function safeMark(env: Env, id: string, column: "owner_alerted_at") {
  try {
    await markSent(env.DB, id, column, new Date().toISOString());
  } catch (err) {
    console.error(`Could not record ${column} for lead ${id}:`, err instanceof Error ? err.message : err);
  }
}
