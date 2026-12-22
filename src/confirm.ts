// Double opt-in. A form cannot tell the owner of an address from someone typing it, so a sign-up
// waits in `signups` until the owner presses the button behind the link we mail them. Only a form
// whose server has checked the address itself (`verified` in the config) signs people up at once.
import { isList } from './config.ts';
import { checkSignup, onceUnsubscribed, subscribe, subscribed, type Signup } from './contacts.ts';
import type { Env } from './env.ts';
import { confirmedPage, confirmSignupPage, notFound, signupGone } from './pages.ts';
import { escapeHtml } from './render.ts';
import { sendEmail, SesError, type Mail } from './ses.ts';
import { iso, sha256 } from './util.ts';

const hour = 3600_000;
const validMs = 48 * hour;       // how long the link works
const mailAgainMs = 24 * hour;   // one mail a day per address and list, so a form cannot flood an inbox

interface Waiting { id: number; email: string; list: string; first_name: string | null; country: string | null; consent: string; source: string }

// Stores a sign-up to be confirmed. Nothing is stored for an address that is on the list already,
// or that must not be mailed. One statement whatever the address, and the mail goes out after the
// answer, so neither the answer nor its time tells who is on a list.
export async function requestSignup(env: Env, s: Signup, now = new Date()): Promise<{ ok: true }> {
  const { email, list, consent, source, firstName, country } = checkSignup(env.CONFIG, s);
  await env.DB.prepare(`INSERT INTO signups (email, email_hash, list, first_name, country, consent, source, requested_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
    WHERE NOT EXISTS (SELECT 1 FROM suppressions WHERE email_hash = ?2 AND (scope = '*' OR (scope = ?3 AND reason NOT IN (${onceUnsubscribed}))))
      AND NOT EXISTS (SELECT 1 FROM subscriptions s JOIN contacts c ON c.id = s.contact_id WHERE c.email_hash = ?2 AND s.list = ?3)
    ON CONFLICT (email_hash, list) DO UPDATE SET first_name = excluded.first_name, country = excluded.country, consent = excluded.consent,
      source = excluded.source, requested_at = excluded.requested_at, token_hash = NULL
    WHERE signups.requested_at <= ?9`)
    .bind(email, await sha256(email), list, firstName, country, consent, source, iso(now), iso(new Date(now.getTime() - mailAgainMs))).run();
  return { ok: true };
}

// Mails those who have not had their link. Runs after each sign-up, and every minute from the cron
// for any that failed. Each row is claimed by its token before SES is called, so two runs at once
// send one mail. Errors are logged without the address, and never reach the person signing up.
export async function mailConfirmations(env: Env, max = 10): Promise<number> {
  const waiting = (await env.DB.prepare('SELECT id, email, list FROM signups WHERE token_hash IS NULL ORDER BY requested_at, id LIMIT ?').bind(max)
    .all<Pick<Waiting, 'id' | 'email' | 'list'>>()).results;
  const drop = (id: number) => env.DB.prepare('DELETE FROM signups WHERE id = ?').bind(id).run();
  let sent = 0;
  for (const w of waiting) {
    // The list left the config meanwhile.
    if (!isList(env.CONFIG, w.list)) { await drop(w.id); continue; }
    const token = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    const hash = await sha256(token);
    const claimed = await env.DB.prepare('UPDATE signups SET token_hash = ? WHERE id = ? AND token_hash IS NULL').bind(hash, w.id).run();
    if (!claimed.meta.changes) continue;
    try {
      await sendEmail(env, confirmationMail(env, w.email, w.list, token));
      sent++;
    } catch (error) {
      const outcome = error instanceof SesError ? error.outcome : 'unsure';
      console.error(JSON.stringify({ event: 'confirmation_failed', list: w.list, error: error instanceof SesError ? error.message : 'network' }));
      // SES will not mail this address.
      if (outcome === 'recipient') await drop(w.id);
      // Nothing went out: the next run tries again. The rest would fail the same way now.
      if (outcome === 'throttled' || outcome === 'account') {
        await env.DB.prepare('UPDATE signups SET token_hash = NULL WHERE id = ? AND token_hash = ?').bind(w.id, hash).run();
        break;
      }
      // Unsure whether SES took it: rather none than one a minute. The person can sign up again in a day.
    }
  }
  return sent;
}

// Fixed text: nothing the person at the form typed goes into a mail to someone who may be another.
function confirmationMail(env: Env, to: string, list: string, token: string): Mail {
  const { name, from, replyTo } = env.CONFIG.lists[list];
  const url = `${env.PUBLIC_URL}/confirm/${token}`;
  const lines = [
    `Someone, we hope you, signed this address up for ${name}. Confirm that it was you:`,
    `The link works for two days. If it was not you, do nothing: you will not be signed up, and we delete your address.`,
    `${env.CONFIG.organization} · ${env.CONFIG.support}`,
  ];
  const p = (s: string, style = '') => `<p style="margin:0 0 20px;${style}">${s}</p>`;
  return {
    from, to, replyTo,
    subject: `Confirm your sign-up for ${name}`,
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:32px 24px;background:#FAFAF7;color:#0A0A0A;font:16px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"><div style="max-width:560px;margin:0 auto">
${p(escapeHtml(lines[0]))}
${p(`<a href="${escapeHtml(url)}" style="display:inline-block;background:#0A0A0A;color:#ffffff;font-weight:700;text-decoration:none;padding:14px 22px">Confirm my sign-up</a>`)}
${p(escapeHtml(lines[1]))}
${p(escapeHtml(lines[2]), 'font-size:13px;color:#6B7280')}
</div></body></html>`,
    text: `${lines[0]}\n\n${url}\n\n${lines[1]}\n\n${lines[2]}`,
    headers: {}, tags: { kind: 'confirmation' },
  };
}

async function find(env: Env, token: string, now = new Date()) {
  const w = await env.DB.prepare(`SELECT id, email, list, first_name, country, consent, source FROM signups WHERE token_hash = ? AND requested_at > ?`)
    .bind(await sha256(token), iso(new Date(now.getTime() - validMs))).first<Waiting>();
  return w && isList(env.CONFIG, w.list) ? w : null;
}

// A GET only shows the button: mail scanners open links.
export async function confirmRoute(env: Env, request: Request, [, token]: string[]): Promise<Response> {
  const w = await find(env, token);
  if (request.method === 'POST') await request.body?.cancel();
  if (!w) return signupGone(env.CONFIG);
  const { name } = env.CONFIG.lists[w.list];
  if (request.method !== 'POST') return confirmSignupPage(env.CONFIG, name);
  await subscribe(env, { email: w.email, list: w.list, consent: w.consent, source: w.source, firstName: w.first_name, country: w.country });
  await env.DB.prepare('DELETE FROM signups WHERE id = ?').bind(w.id).run();
  // An address that bounced or complained after the mail went out stays off: do not say it is on.
  return await subscribed(env, w.email, w.list) ? confirmedPage(env.CONFIG, name) : notFound(env.CONFIG);
}

export async function sweepSignups(env: Env, now = new Date()) {
  await env.DB.prepare('DELETE FROM signups WHERE requested_at <= ?').bind(iso(new Date(now.getTime() - validMs))).run();
}
