/**
 * Bundled seed manifest: intentionally EMPTY in the open-source
 * release. No library media or metadata ships with the app; the
 * library comes from the household's own backend after pairing.
 * pickLibraryCache treats an empty seed as "no cache", so first run
 * shows the setup/pairing flow instead of someone else's library.
 */
export const SEED_LIBRARY_CACHE_JSON = '{"version":1,"savedAt":null,"tracks":[],"playlists":[]}';
