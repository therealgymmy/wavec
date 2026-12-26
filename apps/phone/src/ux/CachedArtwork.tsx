import { useEffect, useState } from 'react';
import {
  Image,
  View,
  type ImageResizeMode,
  type ImageSourcePropType,
  type ImageStyle,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { cachedArtworkUriSync, ensureArtworkCached } from '../artworkCache';

/**
 * Artwork image backed by the persistent disk cache (the owner Dec 20,
 * 2026). First render paints the cached file synchronously when one
 * exists — no network, no placeholder flash, works offline. On a
 * miss it shows the fallback/placeholder while the cache downloads
 * in the background, then swaps in. It never points RN Image at the
 * remote URL, so expiring signed URLs cannot strand it.
 */
export function CachedArtwork({
  cacheId,
  remoteUrl,
  fallback,
  style,
  resizeMode = 'cover',
  blurRadius,
}: {
  /** Stable identity (track/show/episode), never the URL. */
  cacheId: string | undefined;
  remoteUrl?: string;
  /** Bundled placeholder shown on a cache miss (music cat). */
  fallback?: ImageSourcePropType;
  style?: StyleProp<ImageStyle>;
  resizeMode?: ImageResizeMode;
  blurRadius?: number;
}) {
  const [localUri, setLocalUri] = useState<string | null>(() =>
    cachedArtworkUriSync(cacheId),
  );
  // Identity changed under a reused row: re-read synchronously during
  // render so the previous track's art never paints for the new one.
  const [shownCacheId, setShownCacheId] = useState(cacheId);
  if (shownCacheId !== cacheId) {
    setShownCacheId(cacheId);
    setLocalUri(cachedArtworkUriSync(cacheId));
  }

  useEffect(() => {
    if (!cacheId || !remoteUrl) return;
    let alive = true;
    void ensureArtworkCached(cacheId, remoteUrl).then((uri) => {
      if (alive && uri) setLocalUri((prev) => (prev === uri ? prev : uri));
    });
    return () => {
      alive = false;
    };
  }, [cacheId, remoteUrl]);

  if (localUri) {
    return (
      <Image
        key={`cached:${cacheId}:${localUri}`}
        source={{ uri: localUri }}
        style={style}
        resizeMode={resizeMode}
        blurRadius={blurRadius}
      />
    );
  }
  if (fallback) {
    return (
      <Image
        key={`fallback:${cacheId ?? 'none'}`}
        source={fallback}
        style={style}
        resizeMode={resizeMode}
        blurRadius={blurRadius}
      />
    );
  }
  return <View style={style as StyleProp<ViewStyle>} />;
}
