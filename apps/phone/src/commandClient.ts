import type { Command, CommandAck, CommandEnvelope, ConnectionStatus, PlayerStateReport } from './types';
import { executeRemoteCommandOnce, fetchPendingCommand } from './remoteCommands';
import {
  authHeaders,
  backendConfigSync,
  loadBackendConfig,
  onBackendConfigChange,
  type BackendConfig,
} from './backend/config';
import { trackApi } from './diagnostics';

/**
 * Command channel client: assistant -> owner's Cloudflare backend -> app.
 *
 * Identity is the per-device pairing token from the Keychain
 * (src/backend/config.ts). There is no embedded app secret and no
 * client-selected device channel: the backend routes commands by the
 * token's principal record, so a simulator and a phone are isolated by
 * pairing separately, not by a build-time env var.
 *
 * HONEST CONSTRAINT (iOS, not a bug): silent push is throttled and a
 * force-quit app is not woken at all. Phase 1 layers socket delivery,
 * silent-push headless start (src/pushWake.ts + src/headlessPlayback.ts),
 * execution ack, and a visible Play-action fallback if no playing ack
 * arrives. While audio is playing, the websocket stays alive and remote
 * commands work locked / in pocket.
 *
 * Transport: hibernating websocket primary; HTTP polling fallback while
 * the socket is down. Unpaired = no-op, app stays fully local.
 */

const COMMAND_TYPES = new Set(['play', 'pause', 'resume', 'next', 'previous', 'seek', 'set_queue', 'download_all', 'download_track', 'shuffle', 'show_podcasts', 'podcast_download', 'podcast_play']);

/** Shape-check an untrusted command before it reaches the player. */
export function isValidCommand(cmd: unknown): cmd is Command {
  if (!cmd || typeof cmd !== 'object') return false;
  const c = cmd as Record<string, unknown>;
  if (typeof c.type !== 'string' || !COMMAND_TYPES.has(c.type)) return false;
  if (c.type === 'seek') return typeof c.seconds === 'number' && Number.isFinite(c.seconds);
  if (c.type === 'set_queue') return Array.isArray(c.tracks);
  if (c.type === 'download_track') return typeof c.trackId === 'string' && c.trackId.length > 0;
  if (c.type === 'shuffle') return c.enabled === undefined || typeof c.enabled === 'boolean';
  if (c.type === 'podcast_play') {
    return (c.showTitle === undefined || typeof c.showTitle === 'string') &&
      (c.episodeId === undefined || typeof c.episodeId === 'string');
  }
  return true;
}

interface Handlers {
  onCommand: (envelope: CommandEnvelope) => Promise<CommandAck>;
  onStatus: (status: ConnectionStatus) => void;
}

export class CommandClient {
  private ws: WebSocket | null = null;
  // Generation guard: every connect/stop bumps this; events from a stale
  // socket are ignored so they cannot schedule extra reconnects. The
  // backend also closes older sockets per principal (newest wins).
  private generation = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = 0;
  readonly clientSessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private stopped = false;
  private backoffMs = 1000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  // Background-quiet: polling fallback fetches every 5s foregrounded,
  // 30s backgrounded. The websocket is the primary path.
  private backgrounded = false;
  private config: BackendConfig | null = null;
  private unsubscribe: (() => void) | null = null;
  private lastCommandSeq = 0;
  // False until we have seen a seq (socket or poll baseline). Without a
  // baseline, the first polling fallback would replay queued history
  // into a fresh app session.
  private seqInitialized = false;

  constructor(private handlers: Handlers) {}

  setBackgrounded(backgrounded: boolean): void {
    this.backgrounded = backgrounded;
  }

  start(): void {
    this.stopped = false;
    // Pairing/unpairing in Settings restarts the channel live.
    this.unsubscribe = onBackendConfigChange((config) => {
      if (this.stopped) return;
      this.config = config;
      this.seqInitialized = false;
      this.lastCommandSeq = 0;
      this.teardownSocket();
      if (!config) {
        this.handlers.onStatus('unconfigured');
        return;
      }
      this.connect();
    });
    void loadBackendConfig().then((config) => {
      if (this.stopped) return;
      this.config = config;
      if (!config) {
        this.handlers.onStatus('unconfigured');
        return;
      }
      this.connect();
    });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.teardownSocket();
  }

  private teardownSocket(): void {
    this.generation += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    this.stopPolling();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
    }
  }

  private startHeartbeat(ws: WebSocket, gen: number): void {
    this.stopHeartbeat();
    this.lastFrameAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || gen !== this.generation || this.ws !== ws) return;
      // Half-open socket (iOS killed TCP while JS suspended): no frames
      // for 70s despite pings -> force a clean reconnect.
      if (Date.now() - this.lastFrameAt > 70000) {
        try { ws.close(); } catch { /* scheduleReconnect via onclose */ }
        if (this.ws === ws) this.scheduleReconnect(gen);
        return;
      }
      try { ws.send(JSON.stringify({ kind: 'ping' })); } catch { /* onclose handles */ }
    }, 25000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  /** Report player state back to the backend (best-effort). */
  reportState(state: PlayerStateReport): void {
    const config = this.config ?? backendConfigSync();
    if (!config) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'state', state }));
        return;
      } catch {
        // Socket died between check and send; fall through to HTTP.
      }
    }
    const startedAt = Date.now();
    void fetch(`${config.backendUrl}/v2/player-state`, {
      method: 'POST',
      headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    }).then((res) => trackApi('player-state', startedAt, res.ok, res.status))
      .catch(() => trackApi('player-state', startedAt, false));
  }

  /** Dispatch once and ack only after the executor returns. The shared
   *  coordinator dedupes socket/poll/push deliveries and posts the ack;
   *  start commands therefore ack "playing" only on confirmed playback. */
  private dispatch(envelope: CommandEnvelope): boolean {
    if (typeof envelope.seq === 'number') {
      if (this.seqInitialized && envelope.seq <= this.lastCommandSeq) {
        // Still route through the coordinator: it re-acks the recorded
        // result without re-executing, converging a lost first ack.
        void executeRemoteCommandOnce(envelope, this.handlers.onCommand);
        return false;
      }
      this.lastCommandSeq = Math.max(this.lastCommandSeq, envelope.seq);
      this.seqInitialized = true;
    }
    void executeRemoteCommandOnce(envelope, this.handlers.onCommand);
    return true;
  }

  /** On (re)connect, a start command queued while the app was dead must
   *  not be baselined away. Fetch the backend's pending start command
   *  (short expiry enforced server + client) and execute it. */
  private async drainPendingStart(): Promise<void> {
    const pending = await fetchPendingCommand({ source: 'silent' });
    if (pending) this.dispatch(pending);
  }

  private connect(): void {
    const config = this.config;
    if (this.stopped || !config) return;
    // One live socket per client, ever: close any predecessor first.
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try { old.close(); } catch { /* already closed */ }
    }
    const gen = ++this.generation;
    this.handlers.onStatus('connecting');
    const wsUrl = `${config.backendUrl.replace(/^http/, 'ws')}/v2/ws`;
    // React Native's WebSocket accepts a third options arg with headers
    // (the DOM lib types don't know about it, hence the cast). The token
    // travels in the Authorization header, never in the URL.
    const WS = WebSocket as unknown as new (
      url: string,
      protocols?: string | string[],
      options?: { headers: Record<string, string> },
    ) => WebSocket;
    const ws = new WS(wsUrl, undefined, { headers: authHeaders(config) });
    this.ws = ws;

    ws.onopen = () => {
      if (gen !== this.generation || this.ws !== ws) return;
      this.backoffMs = 1000;
      this.stopPolling();
      this.startHeartbeat(ws, gen);
      this.handlers.onStatus('connected');
      void this.drainPendingStart();
    };
    ws.onmessage = (event) => {
      if (gen !== this.generation || this.ws !== ws) return;
      this.lastFrameAt = Date.now();
      try {
        const msg = JSON.parse(String(event.data)) as {
          kind?: string; seq?: number; commandId?: string; issuedAt?: number;
          expiresAt?: number; fallbackExpiresAt?: number | null;
          visiblePushSentAt?: number | null; targetPrincipalId?: string;
          command?: Command;
        };
        if (msg.kind === 'command' && isValidCommand(msg.command)) {
          this.dispatch({
            seq: typeof msg.seq === 'number' ? msg.seq : undefined,
            commandId: msg.commandId,
            issuedAt: msg.issuedAt,
            expiresAt: msg.expiresAt,
            fallbackExpiresAt: msg.fallbackExpiresAt,
            visiblePushSentAt: msg.visiblePushSentAt,
            targetPrincipalId: msg.targetPrincipalId,
            source: 'socket',
            command: msg.command,
          });
        }
      } catch {
        // Ignore malformed frames; never crash the player over the channel.
      }
    };
    ws.onclose = () => {
      if (gen !== this.generation) return;
      this.scheduleReconnect(gen);
    };
    ws.onerror = () => { try { ws.close(); } catch { /* onclose follows */ } };
  }

  private scheduleReconnect(gen?: number): void {
    if (this.stopped || !this.config) return;
    if (gen !== undefined && gen !== this.generation) return;
    this.stopHeartbeat();
    this.ws = null;
    this.handlers.onStatus('polling');
    this.startPolling();
    // Clear before overwrite: two pending timers = two connect() calls
    // = leaked duplicate socket.
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs + Math.random() * 500;
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** Polling fallback: fetch commands missed while the socket was down. */
  private startPolling(): void {
    if (this.pollTimer) return;
    const poll = async () => {
      const config = this.config;
      if (!config) return;
      const pollStartedAt = Date.now();
      try {
        const res = await fetch(`${config.backendUrl}/v2/commands?since=${this.lastCommandSeq}`, {
          headers: authHeaders(config),
        });
        if (!res.ok) {
          trackApi('command-poll', pollStartedAt, false, res.status);
          return;
        }
        const body = (await res.json()) as {
          commands?: Array<Partial<CommandEnvelope> & { seq: number; command: Command }>;
        };
        const items = Array.isArray(body.commands) ? body.commands : [];
        if (!this.seqInitialized) {
          // First contact via polling: execute only a fresh pending
          // start command; baseline other history without replaying it.
          for (const item of items) {
            if (typeof item.seq === 'number') {
              this.lastCommandSeq = Math.max(this.lastCommandSeq, item.seq);
            }
          }
          this.seqInitialized = true;
          await this.drainPendingStart();
          return;
        }
        for (const item of items) {
          if (typeof item.seq !== 'number' || item.seq <= this.lastCommandSeq) continue;
          if (isValidCommand(item.command)) {
            this.dispatch({ ...item, source: 'poll', command: item.command });
          } else {
            this.lastCommandSeq = item.seq;
          }
        }
      } catch {
        // Still offline; next tick retries.
        trackApi('command-poll', pollStartedAt, false);
      } finally {
        if (this.pollTimer !== null) {
          this.pollTimer = setTimeout(() => void poll(), this.backgrounded ? 30000 : 5000);
        }
      }
    };
    this.pollTimer = setTimeout(() => void poll(), 0);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }
}
