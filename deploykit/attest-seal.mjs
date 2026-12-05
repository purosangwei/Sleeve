// The seal the Sleeve site puts on each account sign-in (same as site/attest.mjs). Only the site and the attester
// know ATTEST_TOKEN, so a record added to Pinata by anyone else has no valid seal and is ignored.
import crypto from 'node:crypto';
export const seal = (r, key) => crypto.createHmac('sha256', key).update(['sleeve-attest-v1', r.platform, r.handle, r.wallet.toLowerCase(), r.uid].join('\n')).digest('hex');
