/**
 * Static setup page served by the Worker at GET /setup.
 * No external resources; the bootstrap secret is POSTed same-origin to
 * /v2/setup/claim and never stored in the browser.
 */
export const SETUP_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WaveC — backend setup</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #17100c; color: #fff4e0;
         margin: 0; padding: 24px; line-height: 1.5; }
  main { max-width: 560px; margin: 0 auto; }
  h1 { font-size: 28px; } .muted { color: rgba(255,244,224,.72); }
  label { display: block; margin: 18px 0 6px; font-weight: 600; }
  input, select, textarea { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 10px;
    border: 1px solid rgba(255,244,224,.25); background: rgba(255,244,224,.07); color: #fff4e0; font-size: 16px; }
  button { margin-top: 18px; padding: 12px 20px; border: 0; border-radius: 999px;
    background: #ff5a76; color: #241407; font-size: 16px; font-weight: 700; cursor: pointer; }
  .code { font-size: 34px; letter-spacing: 2px; font-weight: 800; margin: 12px 0; }
  .card { border: 1px solid rgba(255,244,224,.18); border-radius: 16px; padding: 18px; margin-top: 20px; }
  .err { color: #ffb3c0; } code { background: rgba(255,244,224,.12); padding: 1px 6px; border-radius: 6px; }
</style>
</head>
<body>
<main>
  <h1>WaveC backend</h1>
  <p class="muted" id="status">Checking backend…</p>

  <div class="card" id="unconfigured" hidden>
    <h2>One step left: set your bootstrap secret</h2>
    <p>This backend has no <code>OWNER_BOOTSTRAP_SECRET</code> yet, so nobody can claim it.
       You set it yourself — it is never shared with the app or anyone else:</p>
    <ol>
      <li>Generate a long random password in your password manager (32+ characters) and save it there.</li>
      <li>Open the Cloudflare dashboard → Workers &amp; Pages → this Worker → Settings → Variables and Secrets.</li>
      <li>Add a <b>Secret</b> named <code>OWNER_BOOTSTRAP_SECRET</code> with that value, then deploy/save.</li>
      <li>Reload this page and enter the same secret below to get a pairing code.</li>
    </ol>
  </div>

  <form id="claim">
    <p class="muted">This claims the backend for your household and pairs the
       <b>admin phone</b>. Family devices (watches, other phones, TV) are
       provisioned afterwards from that phone — kids need no account.</p>
    <label for="secret">Bootstrap secret</label>
    <input id="secret" type="password" autocomplete="current-password"
           placeholder="The OWNER_BOOTSTRAP_SECRET you set in Cloudflare">
    <button type="submit">Get pairing code</button>
    <p class="err" id="error"></p>
  </form>

  <div class="card" id="result" hidden>
    <h2>Pairing code</h2>
    <p class="muted">Valid for 10 minutes, one use only. <b>Scan the QR code
       with your phone camera</b> — it opens WaveC ready to connect
       (confirm the backend origin in the app). Or paste the payload below
       in the app. For an assistant, give it the payload — it redeems it
       once and stores its own token.</p>
    <div id="qr" style="margin:12px 0"></div>
    <div class="code" id="code"></div>
    <label for="payload">Pairing payload</label>
    <textarea id="payload" rows="4" readonly></textarea>
    <button type="button" id="copy">Copy payload</button>
  </div>

  <form id="recover">
    <label for="recovery">Lost every admin phone? Recovery code</label>
    <input id="recovery" type="password" autocomplete="off"
           placeholder="Printed recovery code from the admin phone">
    <button type="submit">Recover admin access</button>
    <p class="err" id="recover-error"></p>
  </form>

  <p class="muted">Already paired? New pairing codes for other devices are
     created inside the app (Settings), not here. This page only claims an
     unclaimed backend — or re-claims during recovery when the owner has
     temporarily set <code>ALLOW_BOOTSTRAP_RECLAIM=true</code> in Cloudflare.</p>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  fetch('/v2/health').then((r) => r.json()).then((h) => {
    $('status').textContent = h.bootstrapConfigured
      ? (h.claimed ? 'Backend is claimed and running.' : 'Backend is running and not yet claimed.')
      : 'Backend is running but not configured yet.';
    $('unconfigured').hidden = !!h.bootstrapConfigured;
  }).catch(() => { $('status').textContent = 'Could not reach the backend API.'; });

  $('claim').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('error').textContent = '';
    const res = await fetch('/v2/setup/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bootstrapSecret: $('secret').value, kind: 'phone' }),
    });
    const body = await res.json().catch(() => ({}));
    $('secret').value = '';
    if (!res.ok) {
      $('error').textContent = body.error === 'already-claimed'
        ? 'This backend is already claimed. Create pairing codes in the app Settings, or follow the recovery steps in the setup docs.'
        : body.error === 'bootstrap-not-configured'
          ? 'Set OWNER_BOOTSTRAP_SECRET in the Cloudflare dashboard first (steps above), then reload.'
          : 'That did not work (' + (body.error || res.status) + '). Check the secret and try again.';
      return;
    }
    $('result').hidden = false;
    $('qr').innerHTML = body.qrSvg || '';
    $('code').textContent = body.pairingCode;
    $('payload').value = JSON.stringify(body.payload);
  });
  $('recover').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('recover-error').textContent = '';
    const res = await fetch('/v2/setup/recover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryCode: $('recovery').value }),
    });
    const body = await res.json().catch(() => ({}));
    $('recovery').value = '';
    if (!res.ok) {
      $('recover-error').textContent = 'Recovery did not work (' + (body.error || res.status) + ').';
      return;
    }
    $('result').hidden = false;
    $('qr').innerHTML = body.qrSvg || '';
    $('code').textContent = body.pairingCode;
    $('payload').value = JSON.stringify(body.payload);
  });
  $('copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('payload').value).catch(() => $('payload').select());
    $('copy').textContent = 'Copied';
  });
</script>
</body>
</html>`;
