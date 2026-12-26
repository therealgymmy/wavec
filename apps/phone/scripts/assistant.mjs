#!/usr/bin/env node
/**
 * Assistant CLI for a paired WaveC backend.
 *
 *   node apps/phone/apps/phone/scripts/assistant.mjs pair '<pairing-payload-json>'
 *   node apps/phone/scripts/assistant.mjs state
 *   node apps/phone/scripts/assistant.mjs command pause
 *   node apps/phone/scripts/assistant.mjs command seek '{"seconds":42}'
 *   node apps/phone/scripts/assistant.mjs command set_queue '{"tracks":[...]}' --target <principalId>
 *   node apps/phone/scripts/assistant.mjs push-wake [silent|visible]
 *   node apps/phone/scripts/assistant.mjs telemetry [summary|events] [--since ISO] [--limit N]
 *
 * Token custody: `pair` stores {backend, token, principalId} in
 * ~/.config/wavec/assistant.json with 0600 permissions. That file
 * is a credential — never commit it, print it, or paste it into chat.
 * Env overrides: WAVEC_BACKEND, WAVEC_ASSISTANT_TOKEN.
 * Always pass --target when a simulator is paired, so test commands
 * never reach the owner's phone.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const configPath = join(homedir(), '.config', 'wavec', 'assistant.json');

function loadConfig() {
  if (process.env.WAVEC_BACKEND && process.env.WAVEC_ASSISTANT_TOKEN) {
    return {
      backend: process.env.WAVEC_BACKEND.replace(/\/$/, ''),
      token: process.env.WAVEC_ASSISTANT_TOKEN,
    };
  }
  if (existsSync(configPath)) return JSON.parse(readFileSync(configPath, 'utf8'));
  console.error('Not paired. Run: node apps/phone/apps/phone/scripts/assistant.mjs pair \'<payload-json>\'');
  process.exit(2);
}

async function call(config, path, { method = 'GET', body } = {}) {
  const res = await fetch(`${config.backend}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
    process.exit(1);
  }
  return json;
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'pair') {
  const payload = JSON.parse(args[0] ?? '{}');
  if (!payload.backend || !payload.pairingCode) {
    console.error('Usage: assistant.mjs pair \'{"v":1,"backend":"https://…","pairingCode":"XXXXX-XXXXX"}\'');
    process.exit(2);
  }
  const backend = payload.backend.replace(/\/$/, '');
  const res = await fetch(`${backend}/v2/pair/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: payload.pairingCode, name: args[1] ?? 'Assistant' }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.deviceToken) {
    console.error(`Pairing failed: HTTP ${res.status} ${JSON.stringify(body)}`);
    process.exit(1);
  }
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    backend, token: body.deviceToken, principalId: body.principalId,
    scopes: body.scopes, expiresAt: body.expiresAt,
  }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(configPath, 0o600);
  console.log(`Paired as ${body.principalId} (${body.kind}) against ${backend}.`);
  console.log(`Token stored in ${configPath} (0600). Expires: ${body.expiresAt ? new Date(body.expiresAt).toISOString() : 'never'}.`);
} else if (cmd === 'state') {
  console.log(JSON.stringify(await call(loadConfig(), '/v2/player-state'), null, 2));
} else if (cmd === 'command') {
  const type = args[0];
  if (!type) {
    console.error('Usage: assistant.mjs command <type> [json-fields] [--target principalId] [--idempotency-key key] [--wait seconds]');
    process.exit(2);
  }
  let fields = {};
  let targetPrincipalId;
  let idempotencyKey;
  let waitSeconds = 0;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--target') targetPrincipalId = args[++i];
    else if (args[i] === '--idempotency-key') idempotencyKey = args[++i];
    else if (args[i] === '--wait') waitSeconds = Math.max(0, Number(args[++i]) || 0);
    else fields = JSON.parse(args[i]);
  }
  const config = loadConfig();
  const result = await call(config, '/v2/commands', {
    method: 'POST',
    body: {
      command: { type, ...fields },
      ...(targetPrincipalId ? { targetPrincipalId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
  });
  console.log(JSON.stringify(result, null, 2));
  if (waitSeconds > 0 && typeof result.seq === 'number') {
    const deadline = Date.now() + waitSeconds * 1000;
    let status = null;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      status = await call(config, `/v2/commands/${result.seq}/status`);
      const command = status.command ?? status;
      if (command.ackResult || command.status === 'fallback-sent' ||
          command.status === 'superseded' || command.status === 'expired') break;
    }
    console.log(JSON.stringify({ waitedStatus: status }, null, 2));
    const command = status?.command ?? status;
    // Exit nonzero unless playback/execution was actually acked, so a
    // caller cannot mistake queued/push-sent for playing.
    if (!command?.ackResult || command.ackResult === 'error') process.exitCode = 3;
  }
} else if (cmd === 'command-status') {
  const seq = Number(args[0]);
  if (!Number.isInteger(seq) || seq <= 0) {
    console.error('Usage: assistant.mjs command-status <seq>');
    process.exit(2);
  }
  console.log(JSON.stringify(await call(loadConfig(), `/v2/commands/${seq}/status`), null, 2));
} else if (cmd === 'push-wake') {
  const mode = args[0] === 'visible' ? 'visible' : 'silent';
  console.log(JSON.stringify(await call(loadConfig(), '/v2/push-wake', {
    method: 'POST', body: { mode },
  }), null, 2));
} else if (cmd === 'telemetry') {
  const mode = args[0] === 'events' ? 'events' : 'summary';
  const config = loadConfig();
  if (mode === 'summary') {
    console.log(JSON.stringify(await call(config, '/v2/telemetry/summary'), null, 2));
  } else {
    const params = new URLSearchParams();
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--since') params.set('since', args[++i]);
      else if (args[i] === '--limit') params.set('limit', args[++i]);
      else if (args[i] === '--type') params.set('type', args[++i]);
      else if (args[i] === '--severity') params.set('severity', args[++i]);
    }
    console.log(JSON.stringify(
      await call(config, `/v2/telemetry/events?${params.toString()}`), null, 2));
  }
} else if (cmd === 'sync') {
  console.log(JSON.stringify(await call(loadConfig(), '/v2/sync/podcasts'), null, 2));
} else {
  console.error('Commands: pair, state, command, command-status, push-wake, sync, telemetry');
  process.exit(2);
}
