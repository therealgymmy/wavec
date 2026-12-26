import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { authHeaders, loadBackendConfig } from './backend/config';
import { flushTelemetry, initTelemetry, logEvent, trackApi, trackError, trackEvent } from './diagnostics';
import { executeHeadlessCommand } from './headlessPlayback';
import {
  FALLBACK_COMMAND_TTL_MS,
  parseWakeData,
  type ParsedWakeData,
} from './logic/remoteStart';
import { executeRemoteCommandOnce, fetchPendingCommand } from './remoteCommands';
import type { CommandAck, CommandEnvelope } from './types';

/**
 * Silent-push wake + visible Play fallback (Phase 1).
 *
 * This module MUST be imported at top level from index.ts. Handler,
 * category, response listener, push-token listener, and background task
 * are all registered at module scope because a headless background
 * launch may never mount React.
 *
 * Wake flow: parse seq/commandId -> fetch the pending unexpired command
 * from the backend -> execute through the React player if it is alive,
 * otherwise through the imperative headless player -> ack only after
 * execution/playback confirmation. Force-quit apps are not woken by
 * silent push at all; the backend escalates to a visible Play
 * notification after 12s without a playing ack.
 */

export const BACKGROUND_NOTIFICATION_TASK = 'wavec-background-notification';
export const PLAY_CATEGORY_ID = 'wavec-play';
export const PLAY_ACTION_ID = 'wavec-play-action';
/** A pending wake intent older than this must never resume music
 *  unprompted; matches the backend visible-fallback expiry. */
export const PENDING_TTL_MS = FALLBACK_COMMAND_TTL_MS;

type CommandHandler = (envelope: CommandEnvelope) => Promise<CommandAck>;

let commandHandler: CommandHandler | null = null;

export function setPushWakeCommandHandler(handler: CommandHandler): () => void {
  commandHandler = handler;
  return () => {
    if (commandHandler === handler) commandHandler = null;
  };
}

/** Back-compat name for App registration; handler now receives the full
 *  command envelope and returns the ack result. */
export const setPushWakeResumeHandler = setPushWakeCommandHandler;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCommandHandler(ms: number): Promise<CommandHandler | null> {
  const deadline = Date.now() + ms;
  while (!commandHandler && Date.now() < deadline) await sleep(50);
  return commandHandler;
}

const seenWakeIds = new Set<string>();

async function executeWake(
  parsed: ParsedWakeData | null,
  source: 'silent' | 'response',
): Promise<CommandAck> {
  // A wake may be the process's first JS: start the telemetry
  // session here (no-op when the app already initialized it).
  initTelemetry('headless');
  const wakeKey = `${source}:${parsed?.commandId ?? parsed?.wakeId ?? parsed?.seq ?? 'manual'}`;
  trackEvent('push.wake_received', {
    outcome: 'observed',
    props: {
      deliverySource: source,
      ...(parsed?.commandType ? { commandType: parsed.commandType } : {}),
      ...(typeof parsed?.seq === 'number' ? { commandSeq: parsed.seq } : {}),
    },
  });
  if (seenWakeIds.has(wakeKey)) {
    logEvent('push-wake-duplicate', wakeKey);
    trackEvent('push.wake_duplicate', {
      outcome: 'observed', props: { deliverySource: source, duplicate: true },
    });
    return { result: 'executed', detail: 'duplicate-wake-inflight' };
  }
  seenWakeIds.add(wakeKey);
  try {
    return await executeWakeInner(parsed, source);
  } finally {
    seenWakeIds.delete(wakeKey);
  }
}

async function executeWakeInner(
  parsed: ParsedWakeData | null,
  source: 'silent' | 'response',
): Promise<CommandAck> {
  const pending = await fetchPendingCommand({ seq: parsed?.seq, source });
  const envelope: CommandEnvelope = pending ?? {
    seq: parsed?.seq,
    commandId: parsed?.commandId ?? parsed?.wakeId,
    issuedAt: parsed?.issuedAt,
    expiresAt: parsed?.expiresAt,
    targetPrincipalId: parsed?.targetPrincipalId,
    source,
    // Manual/legacy wake with no pending row: resume is the only safe
    // interpretation. A set_queue wake without its command must not
    // silently turn into resuming the wrong queue.
    command: parsed?.commandType === 'set_queue'
      ? { type: 'set_queue', tracks: [], autoplay: true }
      : parsed?.commandType === 'podcast_play'
        ? { type: 'podcast_play' }
        : { type: 'resume' },
  };
  if (!pending && (parsed?.commandType === 'set_queue' || parsed?.commandType === 'podcast_play')) {
    logEvent('push-wake-pending-missing', parsed?.commandType ?? 'set_queue');
    trackEvent('push.wake_failed', {
      severity: 'error', outcome: 'failed',
      props: { deliverySource: source, commandType: parsed?.commandType ?? 'set_queue', reason: 'pending-command-missing' },
    });
    return { result: 'error', detail: 'pending-command-missing' };
  }

  const handler = await waitForCommandHandler(source === 'response' ? 1_500 : 500);
  const wakeStartedAt = Date.now();
  const ack = handler
    ? await executeRemoteCommandOnce(envelope, handler)
    : await executeHeadlessCommand(envelope);
  logEvent(handler ? 'push-wake-execute-app' : 'push-wake-execute-headless',
    `${source}:${envelope.command.type}`);
  trackEvent('push.wake_executed', {
    outcome: ack.result === 'error' ? 'failed' : 'succeeded',
    severity: ack.result === 'error' ? 'warn' : 'info',
    durationMs: Date.now() - wakeStartedAt,
    props: {
      deliverySource: source, commandType: envelope.command.type,
      ackResult: ack.result, headless: !handler,
      ...(typeof envelope.seq === 'number' ? { commandSeq: envelope.seq } : {}),
      ...(ack.trackId ? { trackId: ack.trackId } : {}),
    },
  });
  void flushTelemetry('error');
  return ack;
}

/** User tapped the visible fallback's Play action (or the banner). */
export function handlePushNotificationResponse(
  response: Notifications.NotificationResponse,
): void {
  const action = response.actionIdentifier;
  if (action !== PLAY_ACTION_ID && action !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
  const data = response.notification?.request?.content?.data;
  const parsed = parseWakeData(data);
  const categoryId = response.notification?.request?.content?.categoryIdentifier;
  if (!parsed && categoryId !== PLAY_CATEGORY_ID) return;
  void executeWake(parsed, 'response').catch((err) => {
    logEvent('push-response-failed', String(err).slice(0, 200));
    trackError('push.wake_failed', err, { props: { deliverySource: 'response' } });
  });
}

// Module-scope notification presentation + Play category. Registration
// is idempotent; failures never block playback.
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });
} catch (err) {
  logEvent('push-handler-failed', String(err).slice(0, 200));
}

export async function registerPlayNotificationCategory(): Promise<void> {
  try {
    await Notifications.setNotificationCategoryAsync(PLAY_CATEGORY_ID, [
      {
        identifier: PLAY_ACTION_ID,
        buttonTitle: 'Play',
        options: { opensAppToForeground: true },
      },
    ]);
    logEvent('push-category-registered', PLAY_CATEGORY_ID);
  } catch (err) {
    logEvent('push-category-failed', String(err).slice(0, 200));
  }
}
void registerPlayNotificationCategory();

try {
  Notifications.addNotificationResponseReceivedListener(handlePushNotificationResponse);
  // Cold start from a tap: the listener may miss the launching response.
  const last = Notifications.getLastNotificationResponse();
  if (last) {
    if (Date.now() - last.notification.date <= PENDING_TTL_MS) {
      handlePushNotificationResponse(last);
    }
    Notifications.clearLastNotificationResponse();
  }
} catch (err) {
  logEvent('push-response-listener-failed', String(err).slice(0, 200));
}

// Top-level background task definition — module scope, before React.
TaskManager.defineTask<Notifications.NotificationTaskPayload>(
  BACKGROUND_NOTIFICATION_TASK,
  async ({ data, error }) => {
    if (error) {
      logEvent('push-wake-task-error', String(error.message ?? error).slice(0, 200));
      return Notifications.BackgroundNotificationTaskResult.Failed;
    }
    try {
      if (data && 'actionIdentifier' in data) {
        handlePushNotificationResponse(data);
        return Notifications.BackgroundNotificationTaskResult.NewData;
      }
      const parsed = parseWakeData(data?.data);
      if (!parsed) {
        logEvent('push-wake-ignored', 'unrecognized payload');
        return Notifications.BackgroundNotificationTaskResult.NoData;
      }
      logEvent('push-wake-received', parsed.commandType ?? 'resume');
      const ack = await executeWake(parsed, 'silent');
      logEvent('push-wake-result', ack.result);
      return ack.result === 'error'
        ? Notifications.BackgroundNotificationTaskResult.Failed
        : Notifications.BackgroundNotificationTaskResult.NewData;
    } catch (err) {
      logEvent('push-wake-task-failed', String(err).slice(0, 200));
      return Notifications.BackgroundNotificationTaskResult.Failed;
    }
  },
);

void Notifications.registerTaskAsync(BACKGROUND_NOTIFICATION_TASK).catch((err) => {
  logEvent('push-wake-register-failed', String(err).slice(0, 200));
});

/**
 * POST the Expo push token to the paired backend. Token never logged.
 */
export async function postPushTokenToBackend(token: string): Promise<boolean> {
  const config = await loadBackendConfig();
  if (!config || !token) return false;
  const startedAt = Date.now();
  try {
    const res = await fetch(`${config.backendUrl}/v2/push-token`, {
      method: 'POST',
      headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, platform: 'ios' }),
    });
    logEvent('push-token-posted', `status=${res.status}`);
    trackEvent('push.token_registered', {
      outcome: res.ok ? 'succeeded' : 'failed',
      severity: res.ok ? 'info' : 'warn',
      durationMs: Date.now() - startedAt, coalesceMs: 60_000,
      props: { api: 'push-token', httpStatus: res.status },
    });
    return res.ok;
  } catch (err) {
    logEvent('push-token-post-failed', String(err).slice(0, 200));
    trackApi('push-token', startedAt, false);
    return false;
  }
}

let registeredPushToken: string | null = null;
let tokenRegistrationInFlight: Promise<boolean> | null = null;
let lastTokenRegistrationAt = 0;

/**
 * Register/post the Expo token regardless of alert permission where iOS
 * allows it. Silent/background delivery and visible alerts are separate
 * authorizations; gating token registration on `perm.granted` stranded
 * wake when alerts were denied. No permission prompt is shown here —
 * App still asks on first play for the visible fallback.
 */
export function registerExpoPushToken(options?: { force?: boolean }): Promise<boolean> {
  if (tokenRegistrationInFlight) return tokenRegistrationInFlight;
  const run = (async (): Promise<boolean> => {
    const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
    if (!projectId) return false;
    for (const delay of [0, 2_000, 10_000]) {
      if (delay) await sleep(delay);
      try {
        const token = await Notifications.getExpoPushTokenAsync({ projectId });
        if (!token.data) continue;
        if (!options?.force && registeredPushToken === token.data) return true;
        if (await postPushTokenToBackend(token.data)) {
          registeredPushToken = token.data;
          lastTokenRegistrationAt = Date.now();
          return true;
        }
      } catch (err) {
        logEvent('push-token-failed', String(err).slice(0, 200));
      }
    }
    return false;
  })();
  tokenRegistrationInFlight = run;
  void run.finally(() => {
    if (tokenRegistrationInFlight === run) tokenRegistrationInFlight = null;
  });
  return run;
}

export function resetRegisteredPushToken(): void {
  registeredPushToken = null;
}

// Token rotation listener at module scope. Guard against the
// getExpoPushToken -> device-token-listener feedback loop with the
// in-flight/dedupe checks above and a minimum re-register interval.
try {
  Notifications.addPushTokenListener(() => {
    if (Date.now() - lastTokenRegistrationAt < 30_000) return;
    registeredPushToken = null;
    void registerExpoPushToken({ force: true });
  });
} catch (err) {
  logEvent('push-token-listener-failed', String(err).slice(0, 200));
}
