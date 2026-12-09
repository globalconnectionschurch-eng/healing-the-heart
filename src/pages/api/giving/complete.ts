import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { json } from '../../../lib/server';
import { givingReference, isMonerisGiving, verifyGiving } from '../../../lib/giving-reconciliation';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  try {
    const body = await request.json() as { transactionId?: string; ticket?: string };
    const transactionId = String(body.transactionId ?? '').trim();
    const ticket = String(body.ticket ?? '').trim();
    if (!transactionId || !ticket) return json({ error: 'Payment information is incomplete.' }, 400);
    const row = await env.DB.prepare('SELECT * FROM giving_transactions WHERE transaction_id=? LIMIT 1').bind(transactionId).first<any>();
    if (!row || !isMonerisGiving(row)) return json({ error: 'Giving transaction not found.' }, 404);
    const reference = givingReference(row.external_reference);
    if (reference.ticket !== ticket) return json({ error: 'Payment session does not match this gift.' }, 409);
    if (row.status === 'completed') return json({ ok:true, paid:true });
    if (row.status !== 'pending' && row.status !== 'failed') return json({ error:'This gift is not awaiting payment.' },409);
    const result=await verifyGiving(env,row);
    if(result.status==='completed') return json({ok:true,paid:true,transactionId:result.verification.processorId});
    if(result.verification.outcome==='declined') return json({error:'Moneris declined this gift.',paid:false},402);
    return json({ok:true,paid:false,pending:true,error:'Your payment status is not yet confirmed. We will check automatically. Please do not pay again until the status is verified.'},202);
  } catch {
    return json({error:'Unable to confirm this gift right now. We will check automatically; please do not submit another payment until verified.'},500);
  }
};
