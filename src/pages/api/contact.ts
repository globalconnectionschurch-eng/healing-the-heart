import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { json, sendEmail } from '../../lib/server';

const topics = new Set(['General question', 'Upcoming classes', 'Registration', 'Returning participant', 'Something else', 'Lie / Emotional Needs Tool - Facilitator Request']);
const hosts = new Set(['healingtheheart.ca', 'www.healingtheheart.ca']);
const retry = 'Please complete the security check and try again.';
const unavailable = 'The security check is temporarily unavailable. Please try again later or email healingtheheart.ca@gmail.com directly.';

export const POST: APIRoute = async ({ request }) => {
  let form: FormData;
  try { form = await request.formData(); }
  catch { return json({ error: 'Please submit the contact form.' }, 400); }
  if (String(form.get('website') ?? '').trim()) return json({ ok: true });
  const name = String(form.get('name') ?? '').trim();
  const email = String(form.get('email') ?? '').trim();
  const topic = String(form.get('topic') ?? 'General question').trim();
  const message = String(form.get('message') ?? '').trim();
  if (!name || name.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !message || message.length > 5000 || !topics.has(topic)) {
    return json({ error: 'Please check your name, email, topic, and message (maximum 5,000 characters).' }, 400);
  }
  const token = String(form.get('cf-turnstile-response') ?? '').trim();
  if (!token || token.length > 2048) return json({ error: retry }, 403);
  const secret = String(env.TURNSTILE_SECRET_KEY ?? '').trim();
  if (!secret) return json({ error: unavailable }, 503);
  const ip = request.headers.get('CF-Connecting-IP');
  try {
    if (ip && env.CONTACT_RATE_LIMIT) {
      const { success } = await env.CONTACT_RATE_LIMIT.limit({ key: ip });
      if (!success) return json({ error: 'Too many messages. Please wait one minute and try again.' }, 429);
    }
    const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
      signal: AbortSignal.timeout(10000)
    });
    if (!verification.ok) return json({ error: unavailable }, 503);
    const result = await verification.json() as { success?: boolean; hostname?: string; action?: string; 'error-codes'?: string[] };
    if (result['error-codes']?.some(code => ['internal-error', 'invalid-input-secret', 'missing-input-secret'].includes(code))) {
      return json({ error: unavailable }, 503);
    }
    if (result.success !== true || !hosts.has(result.hostname ?? '') || result.action !== 'contact') {
      return json({ error: retry }, 403);
    }
  } catch {
    return json({ error: unavailable }, 503);
  }

  const body = `New Healing the Heart contact message\n\nName: ${name}\nEmail: ${email}\nTopic: ${topic}\n\nMessage:\n${message}`;
  const result = await sendEmail(env.CONTACT_EMAIL, `Healing the Heart contact: ${topic}`, body);
  if (!result.sent) return json({ error: 'We could not send your message. Please try again or email healingtheheart.ca@gmail.com directly.' }, 502);
  return json({ ok: true });
};
