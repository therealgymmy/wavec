import type { Track } from './types';

/**
 * No bundled tracks in the open-source release (no copyrighted media
 * ships with the app). The queue is empty until the user pairs with
 * their own backend and syncs their library.
 */
export const SEED_TRACKS: Track[] = [];
