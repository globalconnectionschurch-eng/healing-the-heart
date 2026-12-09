// Moneris Checkout receipt lookup only. Never initiate, capture, refund or retry a charge here.
type GivingRow = { id:string; transaction_id:string; amount_cents:number; source:string; method:string; created_by:string; status:string; external_reference:string|null; };
type Reference = { orderNo?:string; ticket?:string; transactionId?:string; verification?:Verification; [key:string]:unknown };
type Verification = { checkedAt:string; outcome:'approved'|'declined'|'unconfirmed'|'review'|'error'; message:string; responseCode?:string; processorId?:string; referenceNo?:string };
type Bindings = { DB:any; MONERIS_STORE_ID?:string; MONERIS_API_TOKEN?:string; MONERIS_CHECKOUT_ID?:string; MONERIS_ENV?:string };
const value = (v:unknown) => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
export function givingReference(raw:unknown): Reference {
  try { const parsed=JSON.parse(String(raw||'{}')); return parsed && typeof parsed==='object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
}
export function isMonerisGiving(row:GivingRow) {
  return row.source==='online' && row.method==='credit_card' && row.created_by==='public_giving';
}
const cents = (v:unknown) => /^\d+(?:\.\d{1,2})?$/.test(value(v)) ? Math.round(Number(v)*100) : null;

export function interpretReceipt(data:any, row:GivingRow, ref:Reference): Omit<Verification,'checkedAt'> {
  const root=data?.response ?? data;
  const receipt=root?.receipt;
  const card=receipt?.cc;
  const success=root?.success === true || root?.success === 'true';
  if (!success || !card) {
    const code=value(root?.response_code ?? root?.error_code ?? root?.error?.code);
    return {outcome:'unconfirmed',message:'Moneris has not returned a final card receipt. Check its order history if this persists.', ...(code && /^\d{1,4}$/.test(code)?{responseCode:code}:{})};
  }
  const code=value(card.response_code);
  const result=value(receipt.result).toLowerCase();
  const order=value(card.order_no ?? root?.request?.order_no);
  const ticket=value(root?.request?.ticket);
  const amount=cents(card.amount ?? root?.request?.cc_total);
  const total=root?.request?.txn_total==null ? null : cents(root.request.txn_total);
  const processorId=value(card.transaction_no);
  const referenceNo=value(card.reference_no);
  // Do not use a generic success message or top-level response code as payment approval.
  if (!ref.orderNo || order!==ref.orderNo || (ticket && ticket!==ref.ticket) ||
      amount!==Number(row.amount_cents) || (root?.request?.txn_total!=null && total!==Number(row.amount_cents))) {
    return {outcome:'review',message:'Receipt identity or amount does not match the stored gift. Review in Moneris before changing the status.'};
  }
  if (!/^\d{1,3}$/.test(code)) return {outcome:'unconfirmed',message:'No final card authorization response was returned.'};
  const details={responseCode:code,...(processorId?{processorId}:{}),...(referenceNo?{referenceNo}:{})};
  if (Number(code)<50 && result==='a' && processorId) return {outcome:'approved',message:'Payment approved by Moneris.',...details};
  if (Number(code)>=50 && result==='d') return {outcome:'declined',message:'Payment declined by Moneris.',...details};
  return {outcome:'review',message:'Moneris returned an inconclusive card receipt. Review the order history.',...details};
}

export async function verifyGiving(env:Bindings,row:GivingRow) {
  const ref=givingReference(row.external_reference);
  const now=new Date().toISOString();
  let verdict:Omit<Verification,'checkedAt'>;
  if (!isMonerisGiving(row)) return {status:row.status,verification:{checkedAt:now,outcome:'review',message:'This is not an online Moneris Checkout transaction.'} as Verification};
  const store=value(env.MONERIS_STORE_ID), token=value(env.MONERIS_API_TOKEN), checkout=value(env.MONERIS_CHECKOUT_ID);
  const configured=value(env.MONERIS_ENV).toLowerCase();
  const environment= configured==='prod'||configured==='production'?'prod':'qa';
  if (!ref.ticket || !ref.orderNo) {
    verdict={outcome:'review',message:'No stored Moneris Checkout ticket or order number. Check the merchant portal.'};
  } else if (ref.environment && ref.environment!==environment) {
    verdict={outcome:'review',message:'The stored payment belongs to another Moneris environment.'};
  } else if (!store || !token || !checkout) {
    verdict={outcome:'error',message:'Moneris credentials are not configured.'};
  } else {
    try {
      const response=await fetch(environment==='prod'?'https://gateway.moneris.com/chktv2/request/request.php':'https://gatewayt.moneris.com/chktv2/request/request.php',{
        method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(10000),
        body:JSON.stringify({store_id:store,api_token:token,checkout_id:checkout,ticket:ref.ticket,environment,action:'receipt'})
      });
      verdict=response.ok ? interpretReceipt(await response.json(),row,ref) : {outcome:'error',message:'Moneris receipt lookup returned HTTP '+response.status+'. Try again later.'};
    } catch {
      verdict={outcome:'error',message:'Could not reach Moneris or read its response. Try again later.'};
    }
  }
  let status=row.status;
  if (row.status==='pending'||row.status==='failed') {
    if (verdict.outcome==='approved') status='completed';
    else if (verdict.outcome==='declined') status='failed';
  } else if (row.status==='completed' && verdict.outcome==='declined') {
    verdict={...verdict,outcome:'review',message:'Moneris returned a decline for a gift recorded as completed. Status unchanged; review manually.'};
  }
  const verification={checkedAt:now,...verdict};
  // Persist only reconciliation metadata; never store the raw card receipt, PAN, expiry, or credentials.
  const saved={...ref,verification,...(verdict.outcome==='approved'?{transactionId:verdict.processorId}:{})};
  // A concurrent callback/admin action may have changed this row. Never overwrite it.
  const update=await env.DB.prepare('UPDATE giving_transactions SET status=?,external_reference=?,updated_at=? WHERE id=? AND status=? AND external_reference IS ?')
    .bind(status,JSON.stringify(saved),now,row.id,row.status,row.external_reference).run();
  if (!update.meta?.changes && !update.changes) {
    const latest=await env.DB.prepare('SELECT status,external_reference FROM giving_transactions WHERE id=?').bind(row.id).first();
    return {status:latest?.status??row.status,verification:givingReference(latest?.external_reference).verification??verification};
  }
  return {status,verification};
}

export async function reconcilePendingGiving(env:Bindings, limit=15) {
  // Wait briefly for the checkout callback. Check recent sessions every five minutes;
  // older ones at most daily, with older unresolved tickets still available for manual lookup.
  const now=Date.now(), minute=new Date(now-2*60000).toISOString(), recent=new Date(now-7*86400000).toISOString(),
    retry=new Date(now-4*60000).toISOString(), daily=new Date(now-86400000).toISOString();
  const rows=await env.DB.prepare(`SELECT * FROM giving_transactions
    WHERE source='online' AND method='credit_card' AND created_by='public_giving' AND status='pending'
    AND created_at<=? AND CASE WHEN json_valid(external_reference) THEN
      json_extract(external_reference,'$.ticket') IS NOT NULL AND json_extract(external_reference,'$.orderNo') IS NOT NULL
      AND COALESCE(json_extract(external_reference,'$.verification.checkedAt'),'')<=CASE WHEN created_at>=? THEN ? ELSE ? END
      ELSE 0 END
    ORDER BY CASE WHEN json_valid(external_reference) THEN COALESCE(json_extract(external_reference,'$.verification.checkedAt'),'') ELSE '' END, created_at
    LIMIT ?`).bind(minute,recent,retry,daily,limit).all();
  const results=[];
  for (const row of rows.results??[]) {
    try { results.push({transactionId:row.transaction_id,...await verifyGiving(env,row)}); }
    catch { results.push({transactionId:row.transaction_id,status:row.status,verification:{outcome:'error',message:'Unable to save verification.'}}); }
  }
  return results;
}
