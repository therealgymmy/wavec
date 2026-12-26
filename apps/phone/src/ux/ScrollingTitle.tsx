import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { marqueePlan } from '../logic/marquee';

/**
 * One-line title that scrolls (marquee) only when it overflows its
 * container — playlist names in library cards and on the playlist
 * detail screen (Dec 19 2026: "A Very Long Playlist Title Indeed" was
 * truncated with an ellipsis). Fitting titles render static.
 *
 * The inner row shrink-wraps to the text's intrinsic width inside an
 * overflow-hidden container; onLayout on both gives the two widths
 * the pure marqueePlan decision needs. Animation is a native-driver
 * translateX loop: pause at start, glide to the tail, pause, glide
 * back, rest, repeat. The full name is always the accessibility
 * label, and Reduce Motion keeps the title still (ellipsized
 * visually, full name for VoiceOver).
 */
export function ScrollingTitle({
  text,
  style,
  containerStyle,
  centerWhenFits = false,
}: {
  text: string;
  style?: StyleProp<TextStyle>;
  containerStyle?: StyleProp<ViewStyle>;
  /** Player song title: centered while it fits, marquee on overflow. */
  centerWhenFits?: boolean;
}) {
  const [containerWidth, setContainerWidth] = useState(0);
  const [textWidth, setTextWidth] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);
  const translateX = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (alive) setReduceMotion(enabled);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      setReduceMotion,
    );
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  const plan = marqueePlan(containerWidth, textWidth);
  const { scrolls, distance, glideMs, pauseMs, restMs } = plan;

  useEffect(() => {
    translateX.stopAnimation();
    translateX.setValue(0);
    if (!scrolls || reduceMotion) return;
    const glide = (toValue: number) =>
      Animated.timing(translateX, {
        toValue,
        duration: glideMs,
        easing: Easing.inOut(Easing.quad),
        useNativeDriver: true,
      });
    // Pauses are hold-timings to the current offset (not
    // Animated.delay, which the ship gate bans for the sidebar
    // settle reminder; same visual result here).
    const hold = (at: number, duration: number) =>
      Animated.timing(translateX, {
        toValue: at,
        duration,
        easing: Easing.linear,
        useNativeDriver: true,
      });
    const loop = Animated.loop(
      Animated.sequence([
        hold(0, pauseMs),
        glide(-distance),
        hold(-distance, pauseMs),
        glide(0),
        hold(0, restMs),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [scrolls, distance, glideMs, pauseMs, restMs, reduceMotion, text, translateX]);

  return (
    <View
      accessible
      accessibilityLabel={text}
      onLayout={(e) => setContainerWidth(e.nativeEvent.layout.width)}
      style={[styles.container, containerStyle]}
    >
      {/* Hidden measuring copy in a very wide box: onTextLayout
          reports the true intrinsic glyph width, unconstrained by
          the card, which is what the overflow decision needs. */}
      <Text
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        numberOfLines={1}
        onTextLayout={(e) => {
          const w = e.nativeEvent.lines[0]?.width ?? 0;
          if (w > 0) setTextWidth(w);
        }}
        style={[style, styles.measure]}
      >
        {text}
      </Text>
      <Animated.View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        style={[
          styles.row,
          centerWhenFits && !scrolls ? { alignSelf: 'center' as const } : null,
          reduceMotion && containerWidth > 0
            ? { width: containerWidth }
            : textWidth > 0
              ? { width: textWidth }
              : null,
          { transform: [{ translateX }] },
        ]}
      >
        <Text
          numberOfLines={1}
          ellipsizeMode={reduceMotion ? 'tail' : 'clip'}
          style={style}
        >
          {text}
        </Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { overflow: 'hidden', alignSelf: 'stretch' },
  row: { alignSelf: 'flex-start', flexShrink: 0 },
  measure: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: 10000,
    opacity: 0,
  },
});
