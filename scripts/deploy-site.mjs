// Kick the Render deploy by hand: `npm run deploy`.
//
// Render's push webhook is not firing for this repo, so a `git push` alone does not ship the
// site. Until that is reconnected in the Render dashboard, run this after pushing.
//
//   RENDER_API_KEY=rnd_...  (Account Settings -> API Keys)
//
const KEY = process.env.RENDER_API_KEY;
const SERVICE = process.env.RENDER_SERVICE_ID || 'srv-dc9h4iou01pc7389ep40'; // the "sleeve" web service

if (!KEY) {
  console.error('Set RENDER_API_KEY first. Render dashboard -> Account Settings -> API Keys.');
  process.exit(1);
}

const res = await fetch(`https://api.render.com/v1/services/${SERVICE}/deploys`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ clearCache: 'do_not_clear' }),
});

if (!res.ok) {
  console.error(`Render said ${res.status}: ${await res.text()}`);
  process.exit(1);
}

const d = await res.json();
console.log(`deploy ${d.id} started (${d.commit?.id?.slice(0, 7) ?? 'latest'}) — https://dashboard.render.com/web/${SERVICE}`);
