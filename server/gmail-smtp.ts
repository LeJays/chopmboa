import nodemailer from "nodemailer";
import type { EmailSender, Env } from "./index.js";

/** Gmail SMTP adapter for Node.js runtimes (Vercel and the local Node server). */
export function createGmailSmtpSender(env: Pick<Env, "GMAIL_SMTP_USER" | "GMAIL_SMTP_APP_PASSWORD" | "EMAIL_FROM">): EmailSender | undefined {
  const user = env.GMAIL_SMTP_USER?.trim();
  const password = env.GMAIL_SMTP_APP_PASSWORD?.replace(/\s+/g, "").trim();
  if (!user && !password) return undefined;
  if (!user || !password) return undefined;

  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass: password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  return async (message) => {
    await transporter.sendMail({
      from: env.EMAIL_FROM?.trim() || user,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  };
}
