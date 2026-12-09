import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const emails = [];
const env = {
  TURNSTILE_SECRET_KEY: 'test-secret',
  CONTACT_EMAIL: 'staff@example.com',
  CONTACT_RATE_LIMIT: { async limit() { return { success: true }; } }
};
globalThis.__contactEnv = env;
globalThis.__contactEmails = emails;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,export const env=globalThis.__contactEnv', shortCircuit: true };
    if (specifier === '../../lib/server') return { url: 'data:text/javascript,' + encodeURIComponent('export const json = (data,status=200)=>Response.json(data,{status}); export const sendEmail = async (...args)=>{globalThis.__contactEmails.push(args);return {sent:true};};'), shortCircuit:true };
    return nextResolve(specifier, context);
  }
});
const { POST } = await import('../src/pages/api/contact.ts');
hooks.deregister();

const request = (overrides = {}, ip = '203.0.113.10') => {
  const body = new FormData();
  for (const [key, value] of Object.entries({ name: 'Test Visitor', email: 'visitor@example.com', topic: 'General question', message: 'I have a question about classes.', 'cf-turnstile-response': 'token', ...overrides })) {
    if (value !== null) body.set(key, value);
  }
  return POST({ request: new Request('https://healingtheheart.ca/api/contact', { method:'POST', body, headers: { 'CF-Connecting-IP': ip } }) });
};
const valid = { success:true, hostname:'healingtheheart.ca', action:'contact' };

test('contact and facilitator send only after valid server-side verification', async t => {
  emails.length = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.deepEqual(JSON.parse(options.body), { secret:'test-secret', response:'token', remoteip:'203.0.113.10' });
    return Response.json(valid);
  });
  assert.equal((await request()).status, 200);
  assert.equal((await request({topic:'Lie / Emotional Needs Tool - Facilitator Request'})).status, 200);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(emails.length, 2);
  assert.match(emails[0][1], /General question/);
  assert.match(emails[1][1], /Facilitator Request/);
});

test('direct bot submissions, forged tokens, replayed tokens, wrong host or action never send', async t => {
  emails.length = 0;
  let result = { success:false, 'error-codes':['invalid-input-response'] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(result));
  assert.equal((await request({'cf-turnstile-response':null})).status,403);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal((await request()).status,403);
  result = {success:false, 'error-codes':['timeout-or-duplicate']};
  assert.equal((await request()).status,403);
  result = {...valid, hostname:'another.example.com'};
  assert.equal((await request()).status,403);
  result = {...valid, action:'login'};
  assert.equal((await request()).status,403);
  assert.equal(emails.length,0);
});

test('honeypot, invalid fields, rate limit, and service outage never send', async t => {
  emails.length = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unavailable'); });
  assert.equal((await request({website:'spam'})).status,200);
  assert.equal((await request({topic:'Injected subject'})).status,400);
  assert.equal((await request({message:'a'.repeat(5001)})).status,400);
  t.mock.method(env.CONTACT_RATE_LIMIT, 'limit', async () => ({success:false}));
  assert.equal((await request()).status,429);
  assert.equal(fetch.mock.callCount(),0);
  env.CONTACT_RATE_LIMIT.limit.mock.restore();
  assert.equal((await request()).status,503);
  env.TURNSTILE_SECRET_KEY = '';
  assert.equal((await request()).status,503);
  env.TURNSTILE_SECRET_KEY = 'test-secret';
  assert.equal(emails.length,0);
});
