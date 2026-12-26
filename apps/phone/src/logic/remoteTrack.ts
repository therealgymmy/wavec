import type { Track } from '../types';
import { sanitizeWaveformPeaks } from './waveform.ts';
import { sanitizeTrackSourceMeta } from '../../../../shared/protocol.ts';

/**
 * Sanitize an untrusted track object (remote set_queue command).
 *
 * Dec 21 2026 regression: this sanitizer dropped waveformPeaks (and
 * artworkKey/source meta), so a remotely queued Fire Year rendered
 * the flat uniform fallback rail even though the backend manifest
 * had real peaks for all 57 tracks. Every metadata field the player
 * renders must survive sanitization — peaks included, re-validated.
 */
export function sanitizeRemoteTrack(raw: unknown, fallbackIndex: number): Track | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const uri =
    typeof t.uri === 'string' && t.uri.trim().length > 0
      ? t.uri
      : typeof t.uri === 'number' && Number.isFinite(t.uri)
        ? t.uri
        : null;
  if (uri === null) return null;
  const headers =
    t.headers && typeof t.headers === 'object' && !Array.isArray(t.headers)
      ? (Object.fromEntries(
          Object.entries(t.headers as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ) as Record<string, string>)
      : undefined;
  const waveformPeaks = sanitizeWaveformPeaks(t.waveformPeaks);
  return {
    id: typeof t.id === 'string' && t.id ? t.id : `remote-${fallbackIndex}`,
    title: typeof t.title === 'string' && t.title ? t.title : 'Unknown title',
    artist: typeof t.artist === 'string' && t.artist ? t.artist : 'Unknown artist',
    ...(typeof t.albumTitle === 'string' && t.albumTitle ? { albumTitle: t.albumTitle } : {}),
    ...(typeof t.artworkUrl === 'string' && t.artworkUrl ? { artworkUrl: t.artworkUrl } : {}),
    ...(typeof t.artworkKey === 'string' && t.artworkKey ? { artworkKey: t.artworkKey } : {}),
    ...(typeof t.key === 'string' && t.key ? { key: t.key } : {}),
    ...(typeof t.durationSec === 'number' && Number.isFinite(t.durationSec)
      ? { durationSec: t.durationSec }
      : {}),
    ...(waveformPeaks ? { waveformPeaks } : {}),
    ...sanitizeTrackSourceMeta(t),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    uri,
    source: 'library',
  };
}
