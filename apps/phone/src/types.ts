import type { LibraryPlaylist } from '../../../shared/protocol';

export type { LibraryPlaylist };

export type TrackSource = 'bundled' | 'library' | 'local';

export interface Track {
  id: string;
  title: string;
  artist: string;
  albumTitle?: string;
  /**
   * Audio source: a streaming URL string (runtime set_queue / library), a
   * local file:// URI (downloaded / imported), or a bundled asset module id
   * (number, from require()/import of a local file — see tracks.ts).
   * Empty string = no source, not playable.
   */
  uri: string | number;
  artworkUrl?: string;
  /** Real duration in seconds when known (manifest/ffprobe); never invented. */
  durationSec?: number;
  source?: TrackSource;
  /** HTTP headers for authenticated streaming (expo-audio {uri, headers}). */
  headers?: Record<string, string>;
  /** R2 object key for library tracks (e.g. "tracks/carefree.mp3"). */
  key?: string;
  /** R2 object key for artwork, when the manifest carries one. */
  artworkKey?: string;
  /** Provenance from the manifest, when the publisher kept it. */
  sourceId?: string;
  sourceUrl?: string;
  /** ISO date/datetime the track was originally published. */
  publishedAt?: string;
  /** 120 display peaks (0-100) computed from the audio at sync time. */
  waveformPeaks?: number[];
}

/** One entry in the R2 library manifest (manifest.json), built by
 *  apps/phone/scripts/sync-library.mjs (repo root). streamUrl/artworkUrl are short-lived signed
 *  URLs minted by the backend at GET /v2/library time; they are never
 *  stored in the manifest itself. */
export interface LibraryManifestTrack {
  id: string;
  title: string;
  artist: string;
  albumTitle?: string;
  durationSec?: number;
  /** R2 object key, served via signed GET /v2/media/<key>. */
  key: string;
  artworkKey?: string;
  artworkUrl?: string;
  streamUrl?: string;
  sizeBytes?: number;
  sourceId?: string;
  sourceUrl?: string;
  publishedAt?: string;
  waveformPeaks?: number[];
}

export interface LibraryManifest {
  version: number;
  generatedAt: string | null;
  tracks: LibraryManifestTrack[];
  /** Music playlists; absent on manifests published before playlists. */
  playlists?: LibraryPlaylist[];
}

export type Command =
  | { type: 'play'; id?: string }
  | { type: 'pause'; id?: string }
  | { type: 'resume'; id?: string }
  | { type: 'next'; id?: string }
  | { type: 'previous'; id?: string }
  | { type: 'seek'; id?: string; seconds: number }
  | { type: 'set_queue'; id?: string; tracks: Track[]; startIndex?: number; autoplay?: boolean }
  | { type: 'download_all'; id?: string }
  | { type: 'download_track'; id?: string; trackId: string }
  | { type: 'shuffle'; id?: string; enabled?: boolean }
  | { type: 'show_podcasts'; id?: string; screen?: string }
  | { type: 'podcast_download'; id?: string; showTitle?: string }
  /** Start a podcast hands-free: no args resumes the most recent
   *  episode; showTitle plays that show's latest; episodeId plays
   *  that episode. Start command: same silent-wake / grace /
   *  visible-fallback semantics as music play. */
  | { type: 'podcast_play'; id?: string; showTitle?: string; episodeId?: string };

export type CommandAckResult = 'playing' | 'paused' | 'executed' | 'error';

export interface CommandAck {
  result: CommandAckResult;
  detail?: string;
  trackId?: string | null;
  currentTime?: number;
}

export interface CommandEnvelope {
  seq?: number;
  commandId?: string;
  issuedAt?: number;
  expiresAt?: number;
  fallbackExpiresAt?: number | null;
  visiblePushSentAt?: number | null;
  targetPrincipalId?: string;
  source: 'socket' | 'poll' | 'silent' | 'response';
  command: Command;
}

export interface PlayerStateReport {
  playing: boolean;
  currentIndex: number;
  trackId: string | null;
  title: string | null;
  currentTime: number;
  duration: number;
  queueLength: number;
  downloadedCount?: number;
  libraryCount?: number;
  shuffleOn?: boolean;
  /** Diagnostics: distinguish iOS kill vs JS suspension vs OTA reload. */
  appState?: string;
  sessionStartedAt?: string;
  /** Interruption watchdog diagnostics (Dec 18 2026 background stops). */
  intentToPlay?: boolean;
  stopDetectedAt?: string | null;
  resumeAttempts?: number;
  lastAutoResumeAt?: string | null;
  headlessPlaybackActive?: boolean;
  lastRemoteCommandAck?: CommandAck | null;
  /** Version identity (Dec 18 2026): which build/OTA is actually running. */
  appVersion?: string;
  otaUpdateId?: string | null;
  runtimeVersion?: string | null;
  channel?: string | null;
  gitCommit?: string;
  isEmbeddedLaunch?: boolean | null;
  /** Tail of persisted diagnostic event log (session/appState/play/track). */
  recentEvents?: { at: string; type: string; detail?: string }[];
  updatedAt: string;
}

export type ConnectionStatus = 'unconfigured' | 'connecting' | 'connected' | 'polling' | 'offline';
