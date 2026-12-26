/**
 * Bundled assets resolve to a Metro asset module id (number): expo-audio
 * accepts it directly as an AudioSource, and Image accepts it as a source.
 */
declare module '*.mp3' {
  const assetId: number;
  export default assetId;
}

declare module '*.png' {
  const assetId: number;
  export default assetId;
}
