import { File, Paths } from 'expo-file-system';
import { authHeaders, loadBackendConfig } from './backend/config';
import { logEvent, trackApi, trackEvent } from './diagnostics';
import {
  isCommandFresh,
  shouldExecuteSeen,
  type SeenCommandRecord,
} from './logic/remoteStart';
import type { Command, CommandAck, CommandEnvelope } from './types';

/**
 * Shared remote-command execution coordinator.
 *
 * The same start command can arrive by websocket, polling, silent push,
 * and visible-notification tap. This module is the single dedupe/ack
 * point for all four: persisted seen records survive an iOS kill, an
 * in-flight map joins concurrent deliveries in one process, and the
 * backend ack is posted only after the executor returns a result.
 * In particular, a start command is never acked "playing" on dispatch.
 */

const SEEN_FILE = 'remote-command-seen.json';
const MAX_SEEN = 100;

let seenCache: SeenCommandRecord[] | null = null;
let seenLoad: Promise<SeenCommandRecord[]> | null = null;
const inFlight = new Map<string, Promise<CommandAck>>();

export function commandKey(envelope: CommandEnvelope): string {
  if (envelope.commandId) return envelope.commandId;
  if (typeof envelope.seq === 'number') return `seq-${envelope.seq}`;
  return `local-${envelope.command.type}-${envelope.issuedAt ?? Date.now()}`;
}

function seenFile(): File {
  return new File(Paths.document, SEEN_FILE);
}

async function loadSeen(): Promise<SeenCommandRecord[]> {
  if (seenCache) return seenCache;
  if (!seenLoad) {
    seenLoad = (async () => {
      try {
        const f = seenFile();
        if (!f.exists) {
          seenCache = [];
          return seenCache;
        }
        const parsed = JSON.parse(await f.text()) as unknown;
        seenCache = Array.isArray(parsed)
          ? parsed.filter((r): r is SeenCommandRecord =>
              !!r && typeof r === 'object' &&
              typeof (r as SeenCommandRecord).key === 'string' &&
              typeof (r as SeenCommandRecord).attempts === 'number' &&
              typeof (r as SeenCommandRecord).at === 'number' &&
              ['playing', 'paused', 'executed', 'error'].includes((r as SeenCommandRecord).result),
            ).slice(-MAX_SEEN)
          : [];
      } catch {
        seenCache = [];
      }
      return seenCache;
    })();
  }
  return seenLoad;
}

async function recordSeen(key: string, ack: CommandAck): Promise<void> {
  const seen = await loadSeen();
  const prior = seen.find((r) => r.key === key);
  const next: SeenCommandRecord = {
    key,
    result: ack.result,
    attempts: (prior?.attempts ?? 0) + 1,
    at: Date.now(),
  };
  seenCache = [...seen.filter((r) => r.key !== key), next].slice(-MAX_SEEN);
  try {
    const f = seenFile();
    if (!f.exists) f.create({ intermediates: true });
    await f.write(JSON.stringify(seenCache));
  } catch {
    // In-memory dedupe still covers this process; backend status/ack is
    // the cross-process backstop.
  }
}

export async function postCommandAck(envelope: CommandEnvelope, ack: CommandAck): Promise<boolean> {
  if (typeof envelope.seq !== 'number') return false;
  const config = await loadBackendConfig();
  if (!config) return false;
  const ackStartedAt = Date.now();
  try {
    const res = await fetch(`${config.backendUrl}/v2/commands/${envelope.seq}/ack`, {
      method: 'POST',
      headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
      body: JSON.stringify(ack),
    });
    logEvent('remote-command-ack', `${envelope.seq}:${ack.result}:status=${res.status}`);
    trackEvent('remote.command_ack', {
      outcome: res.ok ? 'succeeded' : 'failed',
      severity: res.ok ? 'info' : 'warn',
      durationMs: Date.now() - ackStartedAt,
      props: {
        commandType: envelope.command.type, ackResult: ack.result,
        commandSeq: envelope.seq, httpStatus: res.status, api: 'command-ack',
      },
    });
    return res.ok;
  } catch (err) {
    logEvent('remote-command-ack-failed', String(err).slice(0, 200));
    trackApi('command-ack', ackStartedAt, false);
    return false;
  }
}

export function envelopeIsFresh(envelope: CommandEnvelope, now = Date.now()): boolean {
  // Legacy/local synthetic commands have no backend timing; backend
  // envelopes always do. Reject only positively stale backend commands.
  if (typeof envelope.issuedAt !== 'number' || typeof envelope.expiresAt !== 'number') return true;
  return isCommandFresh({
    issuedAt: envelope.issuedAt,
    expiresAt: envelope.expiresAt,
    fallbackExpiresAt: envelope.fallbackExpiresAt,
    visiblePushSentAt: envelope.visiblePushSentAt,
    source: envelope.source,
    now,
  });
}

export async function executeRemoteCommandOnce(
  envelope: CommandEnvelope,
  executor: (envelope: CommandEnvelope) => Promise<CommandAck>,
): Promise<CommandAck> {
  const key = commandKey(envelope);
  const existing = inFlight.get(key);
  if (existing) return existing;

  const run = (async (): Promise<CommandAck> => {
    trackEvent('remote.command_received', {
      outcome: 'observed',
      props: {
        commandType: envelope.command.type,
        deliverySource: envelope.source,
        ...(typeof envelope.seq === 'number' ? { commandSeq: envelope.seq } : {}),
      },
    });
    if (!envelopeIsFresh(envelope)) {
      const ack: CommandAck = { result: 'error', detail: 'stale-command' };
      logEvent('remote-command-stale', `${key}:${envelope.command.type}`);
      trackEvent('remote.command_stale', {
        severity: 'warn', outcome: 'failed',
        props: {
          commandType: envelope.command.type, stale: true,
          deliverySource: envelope.source,
          ...(typeof envelope.seq === 'number' ? { commandSeq: envelope.seq } : {}),
        },
      });
      await postCommandAck(envelope, ack);
      return ack;
    }
    const seen = (await loadSeen()).find((r) => r.key === key);
    if (!shouldExecuteSeen(seen, envelope.source)) {
      const ack: CommandAck = {
        result: seen?.result ?? 'executed',
        detail: 'duplicate-delivery',
      };
      logEvent('remote-command-duplicate', `${key}:${ack.result}`);
      trackEvent('remote.command_duplicate', {
        outcome: 'observed',
        props: {
          commandType: envelope.command.type, duplicate: true,
          ackResult: ack.result, deliverySource: envelope.source,
          ...(typeof envelope.seq === 'number' ? { commandSeq: envelope.seq } : {}),
        },
      });
      // Re-ack so the backend converges even if the first ack was lost.
      await postCommandAck(envelope, ack);
      return ack;
    }
    let ack: CommandAck;
    try {
      ack = await executor(envelope);
    } catch (err) {
      ack = { result: 'error', detail: String(err).slice(0, 200) };
    }
    await recordSeen(key, ack);
    await postCommandAck(envelope, ack);
    return ack;
  })();

  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

interface PendingResponse {
  command?: Command | null;
  seq?: number;
  commandId?: string;
  issuedAt?: number;
  expiresAt?: number;
  fallbackExpiresAt?: number | null;
  visiblePushSentAt?: number | null;
  targetPrincipalId?: string;
  reason?: string;
  envelope?: PendingResponse;
}

/** Fetch the pending start command a wake/tap refers to. The backend is
 *  authoritative for expiry/supersede; the client re-checks freshness. */
export async function fetchPendingCommand(input: {
  seq?: number;
  source: 'silent' | 'response';
}): Promise<CommandEnvelope | null> {
  const config = await loadBackendConfig();
  if (!config) return null;
  const pendingStartedAt = Date.now();
  const params = new URLSearchParams({ source: input.source });
  if (typeof input.seq === 'number') params.set('seq', String(input.seq));
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    let res: Response;
    try {
      res = await fetch(`${config.backendUrl}/v2/commands/pending?${params.toString()}`, {
        headers: authHeaders(config),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const body = (await res.json().catch(() => null)) as PendingResponse | null;
    const raw = body?.envelope ?? body;
    if (!raw?.command || typeof raw.command !== 'object') {
      logEvent('remote-pending-none', `${input.source}:${raw?.reason ?? res.status}`);
      trackEvent('remote.pending_fetch', {
        outcome: 'observed', durationMs: Date.now() - pendingStartedAt,
        props: {
          api: 'command-pending', deliverySource: input.source,
          httpStatus: res.status,
          reason: typeof raw?.reason === 'string' ? raw.reason : 'none',
        },
      });
      return null;
    }
    trackApi('command-pending', pendingStartedAt, res.ok, res.status);
    const envelope: CommandEnvelope = {
      seq: typeof raw.seq === 'number' ? raw.seq : input.seq,
      commandId: raw.commandId,
      issuedAt: raw.issuedAt,
      expiresAt: raw.expiresAt,
      fallbackExpiresAt: raw.fallbackExpiresAt,
      visiblePushSentAt: raw.visiblePushSentAt,
      targetPrincipalId: raw.targetPrincipalId,
      source: input.source,
      command: raw.command,
    };
    if (!envelopeIsFresh(envelope)) {
      logEvent('remote-pending-stale', `${commandKey(envelope)}:${envelope.command.type}`);
      return null;
    }
    return envelope;
  } catch (err) {
    logEvent('remote-pending-fetch-failed', String(err).slice(0, 200));
    trackApi('command-pending', pendingStartedAt, false);
    return null;
  }
}
