import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { json, isAdminRequest } from '../../../../lib/server';
import { isMonerisGiving, verifyGiving } from '../../../../lib/giving-reconciliation';

export const prerender=false;
export const POST:APIRoute=async({request})=>{
  if (!(await isAdminRequest(request))) return json({error:'Unauthorized'},401);
  // Only the same-origin giving dashboard may request reconciliation with its admin cookie.
  if(request.headers.get('origin') && request.headers.get('origin')!==new URL(request.url).origin) return json({error:'Forbidden'},403);
  try {
    const body=await request.json() as {transactionId?:string;allPending?:boolean};
    if(body.allPending===true) {
      // Explicit manual refresh ignores the automatic retry window, including older pending transactions.
      const rows=await env.DB.prepare(`SELECT * FROM giving_transactions WHERE source='online' AND method='credit_card' AND created_by='public_giving' AND status='pending'
        ORDER BY CASE WHEN json_valid(external_reference) THEN COALESCE(json_extract(external_reference,'$.verification.checkedAt'),'') ELSE '' END,created_at LIMIT 15`).all<any>();
      const results=[];
      for(const row of rows.results??[]) results.push({transactionId:row.transaction_id,...await verifyGiving(env,row)});
      return json({ok:true,results});
    }
    const id=String(body.transactionId??'').trim();
    if(!id) return json({error:'Select a transaction.'},400);
    const row=await env.DB.prepare('SELECT * FROM giving_transactions WHERE transaction_id=?').bind(id).first<any>();
    if(!row || !isMonerisGiving(row)) return json({error:'No online Moneris Checkout transaction found.'},404);
    return json({ok:true,...await verifyGiving(env,row)});
  } catch {
    return json({error:'Unable to verify with Moneris right now. No additional payment was initiated.'},500);
  }
};
