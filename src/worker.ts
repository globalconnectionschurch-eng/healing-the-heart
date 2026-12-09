import { handle } from '@astrojs/cloudflare/handler';
import { reconcilePendingGiving } from './lib/giving-reconciliation';

export default {
  fetch: handle,
  async scheduled(_controller:any, env:any) {
    const results=await reconcilePendingGiving(env);
    console.log('Giving receipt reconciliation:', results.length, 'checked', results.filter(r=>r.verification.outcome==='approved').length, 'approved');
  }
};
