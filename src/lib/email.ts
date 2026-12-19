import { Resend } from "resend";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface SendEmailOptions {
  /** Recipients; defaults to CONTACT_TO_EMAIL. */
  to?: string[];
  replyTo: string;
  subject: string;
  html: string;
}

export async function sendEmail(
  options: SendEmailOptions,
): Promise<{ ok: boolean; error?: string }> {
  const resend = new Resend(import.meta.env.RESEND_API_KEY);

  const { error } = await resend.emails.send({
    from: import.meta.env.CONTACT_FROM_EMAIL,
    to: options.to?.length ? options.to : [import.meta.env.CONTACT_TO_EMAIL],
    replyTo: options.replyTo,
    subject: options.subject,
    html: options.html,
  });

  if (error) {
    console.error(JSON.stringify({ event: "resend_error", error }));
    return { ok: false, error: "send_failed" };
  }

  return { ok: true };
}

export interface PersonalEmail {
  to: string;
  replyTo: string;
  subject: string;
  html: string;
}

/** Resend accepts up to 100 messages per batch call. */
const BATCH_SIZE = 100;

/**
 * One message per recipient, so addresses aren't shared (PRD 018, R6.5), sent
 * through Resend's batch endpoint. Never throws: a failed batch counts its
 * messages as failed.
 */
export async function sendPersonalEmails(
  messages: PersonalEmail[],
): Promise<{ sent: number; failed: number }> {
  if (messages.length === 0) return { sent: 0, failed: 0 };
  const resend = new Resend(import.meta.env.RESEND_API_KEY);
  const from = import.meta.env.CONTACT_FROM_EMAIL;
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < messages.length; i += BATCH_SIZE) {
    const chunk = messages.slice(i, i + BATCH_SIZE);
    try {
      const { data, error } = await resend.batch.send(
        chunk.map((m) => ({
          from,
          to: [m.to],
          replyTo: m.replyTo,
          subject: m.subject,
          html: m.html,
        })),
      );
      if (error) throw new Error(error.message);
      const count = data?.data.length ?? 0;
      sent += count;
      failed += chunk.length - count;
    } catch (error) {
      failed += chunk.length;
      console.error(
        JSON.stringify({
          event: "resend_batch_error",
          count: chunk.length,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return { sent, failed };
}
