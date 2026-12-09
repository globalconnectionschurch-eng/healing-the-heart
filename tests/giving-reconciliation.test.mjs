import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { interpretReceipt, verifyGiving, reconcilePendingGiving, givingReference } from '../src/lib/giving-reconciliation.ts';

const db=new DatabaseSync(':memory:');
for(const m of ['0001_initial.sql','0002_giving.sql'])db.exec(readFileSync(new URL('../migrations/'+m,import.meta.url),'utf8'));
const env={
  DB:{prepare(sql){return {bind(...args){const st=db.prepare(sql);return {async first(){return st.get(...args)},async run(){const r=st.run(...args);return {meta:{changes:r.changes}}},async all(){return {results:st.all(...args)}}}}}}},
  MONERIS_STORE_ID:'store',MONERIS_API_TOKEN:'token',MONERIS_CHECKOUT_ID:'config',MONERIS_ENV:'production'
};
const stamp=new Date(Date.now()-3*86400000).toISOString();
db.prepare('INSERT INTO students(id,name,email,created_at,updated_at) VALUES(?,?,?,?,?)').run('student','Test','test@example.com',stamp,stamp);
const ref={ticket:'ticket',orderNo:'order',environment:'prod'};
function add(id,status='pending',reference=ref,amount=1000){
  db.prepare('INSERT INTO giving_transactions(id,student_id,source,method,amount_cents,created_by,status,occurred_at,created_at,updated_at,transaction_id,external_reference) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,'student','online','credit_card',amount,'public_giving',status,stamp,stamp,stamp,id,JSON.stringify(reference));
  return row(id);
}
function row(id){return db.prepare('SELECT * FROM giving_transactions WHERE id=?').get(id)}
const receipt=(code='027',result='a',amount='10.00',order='order')=>({response:{success:'true',request:{ticket:'ticket',order_no:'order',txn_total:'10.00'},receipt:{result,cc:{order_no:order,amount,response_code:code,transaction_no:'processor-id',reference_no:'reference',first6last4:'sensitive'}}}});
test('only a final matched card authorization is accepted',()=>{
  const r=add('parser');
  assert.equal(interpretReceipt(receipt(),r,ref).outcome,'approved');
  assert.equal(interpretReceipt(receipt('055','d'),r,ref).outcome,'declined');
  assert.equal(interpretReceipt(receipt('055','a'),r,ref).outcome,'review');
  assert.equal(interpretReceipt({response:{success:'true',response_code:'001',message:'success'}},r,ref).outcome,'unconfirmed');
  assert.equal(interpretReceipt(receipt('027','a','500.00'),r,ref).outcome,'review');
  assert.equal(interpretReceipt(receipt('027','a','10.00','wrong-order'),r,ref).outcome,'review');
});
test('reconciliation checks receipt only and changes only conclusive statuses',async t=>{
  let answer=receipt();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://gateway.moneris.com/chktv2/request/request.php');
    const payload=JSON.parse(options.body);assert.equal(payload.action,'receipt');assert.equal(payload.ticket,'ticket');assert.equal(payload.txn_total,undefined);
    return Response.json(answer);
  });
  let r=add('approved');assert.equal((await verifyGiving(env,r)).status,'completed');
  assert.equal(row('approved').status,'completed');
  assert.equal(givingReference(row('approved').external_reference).transactionId,'processor-id');
  assert.ok(!row('approved').external_reference.includes('sensitive'));
  answer=receipt('055','d');
  r=add('decline');assert.equal((await verifyGiving(env,r)).status,'failed');
  assert.equal(row('decline').status,'failed');
  const existing=await verifyGiving(env,row('approved'));assert.equal(existing.status,'completed');assert.equal(existing.verification.outcome,'review');
  answer={response:{success:'false',response_code:'2003'}};
  r=add('expired');assert.equal((await verifyGiving(env,r)).status,'pending');
  assert.equal(row('expired').status,'pending');
  answer=receipt();r=add('repair','failed');assert.equal((await verifyGiving(env,r)).status,'completed');
  r=add('mismatch','pending',ref,50000);assert.equal((await verifyGiving(env,r)).status,'pending');
  assert.equal(givingReference(row('mismatch').external_reference).verification.outcome,'review');
  answer=receipt();add('scheduled');
  const list=await reconcilePendingGiving(env);
  assert.ok(list.some(x=>x.transactionId==='scheduled'&&x.status==='completed'));
  assert.equal(row('scheduled').status,'completed');
});
