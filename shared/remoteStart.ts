/**
 * Pure Phase 1 remote-start decisions, shared by the app, backend, and
 * tests. Keeping expiry/escalation/throttle/dedupe here makes the exact
 * shipped rules mutation-testable without a phone or Cloudflare.
 */

export const START_COMMAND_TTL_MS = 120_000;
export const FALLBACK_COMMAND_TTL_MS = 10 * 60_000;
export const ESCALATION_DELAY_MS = 12_000;
export const SILENT_PUSH_MIN_INTERVAL_MS = 15_000;
export const SILENT_PUSH_HOURLY_LIMIT = 3;
export const RECEIPT_CHECK_DELAY_MS = 60_000;
/** App ack detail when a remote start was accepted but audio is
 * momentarily interrupted (e.g. the glasses voice call used to ask
 * still holds the session). The app keeps retrying inside its
 * remote-play grace; the visible Play fallback must not fire over
 * that pending start until the grace has had time to succeed. */
export const START_PENDING_ACK_DETAIL = 'start-pending-remote-grace';
export const START_PENDING_GRACE_MS = 180_000;

export type RemoteAckResult = 'playing' | 'paused' | 'executed' | 'error';
export type RemoteCommandStatus =
  | 'queued'
  | 'socket-delivered'
  | 'push-sent'
  | 'fetched'
  | 'acked-playing'
  | 'acked-paused'
  | 'acked-executed'
  | 'acked-error'
  | 'fallback-sent'
  | 'superseded'
  | 'expired';

export interface RemoteCommandLike {
  type?: unknown;
  autoplay?: unknown;
}

/** Commands that are supposed to make audio audible (music or podcast). A set_queue only
 *  counts when autoplay is explicitly true; queueing alone must not
 *  wake the phone or produce a Play notification. */
export function isStartCommand(command: RemoteCommandLike | null | undefined): boolean {
  if (!command || typeof command.type !== 'string') return false;
  return command.type === 'play' || command.type === 'resume' ||
    command.type === 'podcast_play' ||
    (command.type === 'set_queue' && command.autoplay === true);
}

export function commandExpiry(command: RemoteCommandLike, issuedAt: number): {
  expiresAt: number;
  fallbackExpiresAt: number | null;
  escalationAt: number | null;
} {
  if (isStartCommand(command)) {
    return {
      expiresAt: issuedAt + START_COMMAND_TTL_MS,
      fallbackExpiresAt: issuedAt + FALLBACK_COMMAND_TTL_MS,
      escalationAt: issuedAt + ESCALATION_DELAY_MS,
    };
  }
  return {
    expiresAt: issuedAt + FALLBACK_COMMAND_TTL_MS,
    fallbackExpiresAt: null,
    escalationAt: null,
  };
}

export function isCommandFresh(input: {
  issuedAt: number;
  expiresAt: number;
  fallbackExpiresAt?: number | null;
  visiblePushSentAt?: number | null;
  source: 'socket' | 'poll' | 'silent' | 'response';
  now: number;
}): boolean {
  if (!Number.isFinite(input.issuedAt) || !Number.isFinite(input.expiresAt)) return false;
  if (input.now < input.issuedAt - 60_000) return false; // gross clock skew / forged future
  if (input.source === 'response') {
    return !!input.visiblePushSentAt &&
      typeof input.fallbackExpiresAt === 'number' &&
      input.now <= input.fallbackExpiresAt;
  }
  return input.now <= input.expiresAt;
}

export function shouldEscalate(input: {
  isStart: boolean;
  status: string;
  ackResult?: string | null;
  ackDetail?: string | null;
  visiblePushSentAt?: number | null;
  escalationAt?: number | null;
  fallbackExpiresAt?: number | null;
  now: number;
}): boolean {
  if (!input.isStart || input.visiblePushSentAt) return false;
  if (!input.escalationAt || input.now < input.escalationAt) return false;
  if (!input.fallbackExpiresAt || input.now > input.fallbackExpiresAt) return false;
  if (input.status === 'superseded' || input.status === 'expired') return false;
  // A playing ack is success. A paused ack means something deliberately
  // stopped playback after execution; do not nag/restart over that.
  if (input.ackResult === 'playing' || input.ackResult === 'paused') return false;
  // Pending remote start (interrupted session, app retrying): hold the
  // visible fallback until the grace window from issue has elapsed.
  // escalationAt is issuedAt + ESCALATION_DELAY_MS.
  if (
    input.ackResult === 'executed' &&
    input.ackDetail === START_PENDING_ACK_DETAIL &&
    input.now < input.escalationAt - ESCALATION_DELAY_MS + START_PENDING_GRACE_MS
  ) return false;
  return true;
}

export function silentPushDecision(input: {
  now: number;
  lastSilentPushAt?: number | null;
  silentPushesLastHour: number;
  socketDelivered: boolean;
  playerStateAgeMs?: number | null;
  playerPlaying?: boolean | null;
}): { send: boolean; reason: 'send' | 'alive-socket' | 'coalesced' | 'hourly-limit' } {
  // A hibernating socket alone is not proof JS is alive. A socket plus a
  // very recent state report is: skip the scarce silent push then.
  if (
    input.socketDelivered &&
    typeof input.playerStateAgeMs === 'number' &&
    input.playerStateAgeMs >= 0 &&
    input.playerStateAgeMs <= 20_000
  ) {
    return { send: false, reason: 'alive-socket' };
  }
  if (input.silentPushesLastHour >= SILENT_PUSH_HOURLY_LIMIT) {
    return { send: false, reason: 'hourly-limit' };
  }
  if (
    typeof input.lastSilentPushAt === 'number' &&
    input.now - input.lastSilentPushAt < SILENT_PUSH_MIN_INTERVAL_MS
  ) {
    // The just-sent wake fetches the latest pending command, so a second
    // command inside this window is coalesced rather than burning APNs
    // background budget. Escalation still covers a missed wake.
    return { send: false, reason: 'coalesced' };
  }
  return { send: true, reason: 'send' };
}

export function ackStatus(result: RemoteAckResult): RemoteCommandStatus {
  switch (result) {
    case 'playing': return 'acked-playing';
    case 'paused': return 'acked-paused';
    case 'error': return 'acked-error';
    default: return 'acked-executed';
  }
}

/** Playing is terminal. Error may be upgraded by a later successful
 *  retry; executed/paused may be upgraded to playing when confirmation
 *  arrives late. Never downgrade a confirmed playing ack. */
export function shouldAcceptAck(
  current: string | null | undefined,
  next: RemoteAckResult,
): boolean {
  if (!current) return true;
  if (current === 'playing') return false;
  if (next === 'playing') return true;
  if (current === 'error') return next !== 'error';
  return false;
}

export interface SeenCommandRecord {
  key: string;
  result: RemoteAckResult;
  attempts: number;
  at: number;
}

/** Duplicate socket+push delivery must not restart a track. A failed
 *  attempt may retry once from a duplicate wake, and a user tapping the
 *  visible Play fallback may always retry a failed attempt. */
export function shouldExecuteSeen(
  seen: SeenCommandRecord | null | undefined,
  source: 'socket' | 'poll' | 'silent' | 'response',
): boolean {
  if (!seen) return true;
  if (seen.result !== 'error') return false;
  if (source === 'response') return true;
  return seen.attempts < 2;
}

export interface ParsedWakeData {
  wakeId?: string;
  commandId?: string;
  seq?: number;
  commandType?: string;
  issuedAt?: number;
  expiresAt?: number;
  targetPrincipalId?: string;
}

function cleanString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined;
}
function cleanNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Validate the untrusted push payload shapes Expo delivers. */
export function parseWakeData(raw: unknown): ParsedWakeData | null {
  let data: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object') {
    data = raw as Record<string, unknown>;
    if (typeof data.dataString === 'string') return parseWakeData(data.dataString);
  }
  if (!data) return null;
  const type = typeof data.type === 'string' ? data.type : '';
  if (type !== 'resume' && type !== 'play' && type !== 'wake') return null;
  const seq = cleanNumber(data.seq);
  return {
    ...(cleanString(data.wakeId, 128) ? { wakeId: cleanString(data.wakeId, 128) } : {}),
    ...(cleanString(data.commandId, 128) ? { commandId: cleanString(data.commandId, 128) } : {}),
    ...(seq !== undefined && Number.isInteger(seq) && seq > 0 ? { seq } : {}),
    ...(cleanString(data.commandType, 32) ? { commandType: cleanString(data.commandType, 32) } : {}),
    ...(cleanNumber(data.issuedAt) !== undefined ? { issuedAt: cleanNumber(data.issuedAt) } : {}),
    ...(cleanNumber(data.expiresAt) !== undefined ? { expiresAt: cleanNumber(data.expiresAt) } : {}),
    ...(cleanString(data.targetPrincipalId, 128)
      ? { targetPrincipalId: cleanString(data.targetPrincipalId, 128) }
      : {}),
  };
}

export function expoPushMessage(input: {
  token: string;
  mode: 'silent' | 'visible';
  commandId: string;
  seq?: number;
  commandType: string;
  issuedAt: number;
  expiresAt: number;
  targetPrincipalId: string;
}): Record<string, unknown> {
  const data = {
    type: 'wake',
    wakeId: input.commandId,
    commandId: input.commandId,
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    commandType: input.commandType,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    targetPrincipalId: input.targetPrincipalId,
  };
  if (input.mode === 'silent') {
    return {
      to: input.token,
      data,
      _contentAvailable: true,
      priority: 'normal',
      ttl: Math.max(1, Math.ceil((input.expiresAt - input.issuedAt) / 1000)),
      collapseId: input.commandId,
    };
  }
  return {
    to: input.token,
    title: 'WaveC',
    body: 'Tap Play to start music.',
    categoryId: 'wavec-play',
    data,
    priority: 'high',
    ttl: Math.max(1, Math.ceil((input.expiresAt - input.issuedAt) / 1000)),
    collapseId: input.commandId,
  };
}
