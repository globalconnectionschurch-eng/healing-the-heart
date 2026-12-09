import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const database = new DatabaseSync(':memory:');
for (const migration of ['0001_initial.sql', '0002_giving.sql']) {
  database.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
}
database.exec('PRAGMA foreign_keys = ON');

const env = {
  DB: {
    prepare(sql) {
      return {
        bind(...params) {
          const statement = database.prepare(sql);
          return {
            async run() { return statement.run(...params); },
            async first() { return statement.get(...params) ?? null; }
          };
        }
      };
    }
  },
  MONERIS_STORE_ID: 'fake-store',
  MONERIS_API_TOKEN: 'fake-token',
  MONERIS_CHECKOUT_ID: 'fake-checkout',
  MONERIS_ENV: 'qa'
};
globalThis.__givingTestEnv = env;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'data:text/javascript,export const env=globalThis.__givingTestEnv', shortCircuit: true };
    }
    if (specifier === '../../../lib/server') {
      return { url: new URL('../src/lib/server.ts', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});
const { POST } = await import('../src/pages/api/giving/initiate.ts');
hooks.deregister();

const gift = { name: 'Test Donor', email: 'donor@example.com', phone: '5550100', amount: 400, purpose: 'General donation' };
const start = (data = gift) => POST({ request: new Request('https://example.com/api/giving/initiate', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
}) });

test('first-time and returning donors reach checkout without class registration or profile changes', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(url, 'https://gatewayt.moneris.com/chktv2/request/request.php');
    const request = JSON.parse(options.body);
    assert.equal(request.action, 'preload');
    assert.equal(request.txn_total, '400.00');
    assert.match(request.cust_id, /^student_/);
    return Response.json({ ticket: 'test-ticket' });
  });
  const first = await start();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).ticket, 'test-ticket');
  const donor = database.prepare('SELECT * FROM students').get();
  assert.match(donor.id, /^student_/);
  assert.equal(donor.email, gift.email);
  assert.ok(donor.created_at && donor.updated_at);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM registrations').get().n, 0);
  const transaction = database.prepare('SELECT * FROM giving_transactions').get();
  assert.equal(transaction.student_id, donor.id);
  assert.equal(transaction.amount_cents, 40000);
  assert.equal(transaction.status, 'pending');

  const second = await start({ ...gift, email: 'DONOR@EXAMPLE.COM', name: 'Different Name', phone: '5559999' });
  assert.equal(second.status, 200);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM students').get().n, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM giving_transactions WHERE student_id=?').get(donor.id).n, 2);
  assert.equal(database.prepare('SELECT name FROM students').get().name, gift.name);
  assert.equal(calls, 2);

  const invalid = await start({ ...gift, email: '' });
  assert.equal(invalid.status, 400);
  assert.equal(calls, 2);
});
