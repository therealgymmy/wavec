import { useRef } from 'react';
import { Animated, Dimensions, Easing, PanResponder } from 'react-native';
import { SWIPE_DOWN, followFingerY, nextBaseline, swipeDownClaims, swipeDownRelease } from '../logic/gestures';

/**
 * Swipe-down-to-home for full players (Dec 19, 2026).
 *
 * Arbitration, so this never fights the other gestures:
 * - Only claims a touch when the player's own scroll is at the top
 *   (scrollY <= 1, fed by onScroll below) AND the drag is downward-
 *   dominant (dy > 1.8x |dx|) past an 18pt slop — horizontal world
 *   swipes and queue/transcript scrolling keep their touches.
 * - Seek surfaces (waveform / podcast seek bar) capture on touch
 *   down and set the scrub lock; while locked this never claims.
 * - Touches that START on transport controls set the same lock
 *   (controlsTouchLock below): a play/pause tap with thumb roll
 *   (>18pt downward) must never become a dismiss drag — the user
 *   Dec 19 2026 "play/pause button not working", sim-verified
 *   30pt drag-tap dead on both players.
 * - If the user scrolls back to the top mid-touch, the baseline
 *   resets so the accumulated dy does not jump the player down.
 *   The baseline is per-touch: it resets on every touch start,
 *   because a baseline leaked from a queue-scroll touch (negative
 *   dy, pan never granted so release never cleared it) made the
 *   next tap's tiny jitter read as a huge downward drag.
 * The player follows the finger; release past 100pt (or a fast
 * flick) dismisses to the world homepage, otherwise it springs back.
 */
export const SWIPE_DOWN_DISMISS = SWIPE_DOWN;

/** Touch handlers for a controls container: a touch starting on
 * transport controls locks swipe-down dismiss (and, via
 * onLockChange, the world pager) for that touch, so gesture
 * arbitration can never steal a play/pause tap. Unlocks on
 * touch end/cancel; the Pressable still gets its press. */
export function controlsTouchLock(
  lockedRef: React.MutableRefObject<boolean>,
  onLockChange?: (locked: boolean) => void,
) {
  const set = (locked: boolean) => {
    lockedRef.current = locked;
    onLockChange?.(locked);
  };
  return {
    onTouchStart: () => set(true),
    onTouchEnd: () => set(false),
    onTouchCancel: () => set(false),
  };
}

export function useSwipeDownDismiss(opts: {
  onDismiss: () => void;
  /** True while a seek surface owns the touch. */
  scrubLockedRef: React.MutableRefObject<boolean>;
  /** Lock the world pager while dismiss-dragging (reuse scrub lock). */
  onDragChange?: (dragging: boolean) => void;
  /** Shared with the parent so home behind the sheet can scale/dim
   * in sync with the drag (native iOS sheet, Dec 19, 2026). */
  translateY?: Animated.Value;
}) {
  const ownTranslateY = useRef(new Animated.Value(0)).current;
  const translateY = opts.translateY ?? ownTranslateY;
  const scrollYRef = useRef(0);
  const baselineRef = useRef(0);
  const draggingRef = useRef(false);
  const cbRef = useRef(opts);
  cbRef.current = opts;

  const pan = useRef(
    PanResponder.create({
      // Per-touch baseline reset (see header): capture-start is
      // consulted for every touch in the player subtree; returning
      // false never claims the touch, it only clears leaked state.
      onStartShouldSetPanResponderCapture: () => {
        if (!draggingRef.current) baselineRef.current = 0;
        return false;
      },
      onMoveShouldSetPanResponderCapture: (_e, g) => {
        baselineRef.current = nextBaseline(scrollYRef.current, g.dy, baselineRef.current);
        return swipeDownClaims({ locked: cbRef.current.scrubLockedRef.current,
          scrollY: scrollYRef.current, dx: g.dx, dy: g.dy, baseline: baselineRef.current });
      },
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: () => {
        draggingRef.current = true;
        cbRef.current.onDragChange?.(true);
      },
      onPanResponderReject: () => {
        baselineRef.current = 0;
      },
      onPanResponderMove: (_e, g) => {
        const dy = followFingerY(g.dy, baselineRef.current);
        translateY.setValue(dy);
      },
      onPanResponderRelease: (_e, g) => {
        draggingRef.current = false;
        cbRef.current.onDragChange?.(false);
        const verdict = swipeDownRelease(g.dy, baselineRef.current, g.vy);
        baselineRef.current = 0;
        if (verdict === 'dismiss') {
          // Animate the sheet the rest of the way down over the
          // visible home screen instead of vanishing to black.
          Animated.timing(translateY, {
            toValue: Dimensions.get('window').height,
            duration: 260,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }).start(({ finished }) => {
            if (finished) cbRef.current.onDismiss();
          });
        } else {
          Animated.spring(translateY, {
            toValue: 0,
            useNativeDriver: true,
            speed: 20,
            bounciness: 0,
          }).start();
        }
      },
      onPanResponderTerminate: () => {
        draggingRef.current = false;
        cbRef.current.onDragChange?.(false);
        baselineRef.current = 0;
        Animated.spring(translateY, { toValue: 0, useNativeDriver: true, speed: 20, bounciness: 0 }).start();
      },
    }),
  ).current;

  const onScroll = (e: { nativeEvent: { contentOffset: { y: number } } }) => {
    scrollYRef.current = e.nativeEvent.contentOffset.y;
  };

  return { panHandlers: pan.panHandlers, translateY, onScroll };
}
