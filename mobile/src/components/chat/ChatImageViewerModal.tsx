import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Dimensions,
  LayoutChangeEvent,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react-native';

export interface ChatImageViewerProps {
  visible: boolean;
  imageUri: string;
  senderLabel: string;
  formattedTime: string;
  caption?: string;
  isEdited?: boolean;
  isSender?: boolean;
  isPending?: boolean;
  isFailed?: boolean;
  isDelivered?: boolean;
  isRead?: boolean;
  readReceiptColor?: string;
  onClose: () => void;
  onReply?: () => void;
}

const MIN_SCALE = 1;
const DOUBLE_TAP_SCALE = 2.5;
const MAX_SCALE = 4.2;
const DISMISS_DISTANCE = 105;
const DISMISS_VELOCITY = 0.65;
const DRAG_START_THRESHOLD = 4;
const DOUBLE_TAP_DELAY_MS = 290;
const TAP_SLOP_PX = 18;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function getTouchMetrics(
  touches: ReadonlyArray<{ pageX: number; pageY: number }>
): { dist: number; midX: number; midY: number } | null {
  if (!touches || touches.length < 2) return null;
  const t0 = touches[0];
  const t1 = touches[1];
  if (!t0 || !t1) return null;
  return {
    dist: Math.hypot(t1.pageX - t0.pageX, t1.pageY - t0.pageY),
    midX: (t0.pageX + t1.pageX) / 2,
    midY: (t0.pageY + t1.pageY) / 2,
  };
}

/**
 * Edge-to-edge full-screen image viewer with focal-point pinch-to-zoom,
 * double-tap zoom, clamped pan, smooth native-driven swipe-down dismissal,
 * and auto-hiding translucent chrome.
 */
export const ChatImageViewerModal: React.FC<ChatImageViewerProps> = ({
  visible,
  imageUri,
  senderLabel,
  formattedTime,
  caption,
  isEdited,
  isSender,
  isPending,
  isFailed,
  isDelivered,
  isRead,
  readReceiptColor = '#38bdf8',
  onClose,
  onReply,
}) => {
  const insets = useSafeAreaInsets();
  const [viewport, setViewport] = useState(() => {
    const s = Dimensions.get('screen');
    return { width: s.width, height: s.height };
  });
  const viewportRef = useRef(viewport);

  const [imageLoaded, setImageLoaded] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);

  const scaleAnim = useRef(new Animated.Value(1)).current;
  const panXAnim = useRef(new Animated.Value(0)).current;
  const panYAnim = useRef(new Animated.Value(0)).current;
  const dismissYAnim = useRef(new Animated.Value(0)).current;
  const chromeOpacity = useRef(new Animated.Value(1)).current;

  const scaleRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const modeRef = useRef<'idle' | 'pan' | 'pinch' | 'dismiss'>('idle');
  const maxTouchesRef = useRef(0);

  const pinchStartDistRef = useRef(1);
  const pinchStartScaleRef = useRef(1);
  const pinchStartPanRef = useRef({ x: 0, y: 0 });
  const pinchStartMidRef = useRef({ x: 0, y: 0 });

  const panOriginRef = useRef({ panX: 0, panY: 0, dx: 0, dy: 0 });
  const dismissOffsetRef = useRef(0);

  const lastTapAtRef = useRef(0);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chromeVisibleRef = useRef(true);
  const closingRef = useRef(false);

  const handleRootLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (width > 0 && height > 0) {
      viewportRef.current = { width, height };
      setViewport((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      );
    }
  }, []);

  const setChromeShown = useCallback(
    (next: boolean) => {
      chromeVisibleRef.current = next;
      setChromeVisible(next);
      Animated.timing(chromeOpacity, {
        toValue: next ? 1 : 0,
        duration: 160,
        useNativeDriver: true,
      }).start();
    },
    [chromeOpacity]
  );

  const resetAllImmediate = useCallback(() => {
    scaleRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    modeRef.current = 'idle';
    maxTouchesRef.current = 0;
    closingRef.current = false;
    scaleAnim.setValue(1);
    panXAnim.setValue(0);
    panYAnim.setValue(0);
    dismissYAnim.setValue(0);
    chromeOpacity.setValue(1);
    chromeVisibleRef.current = true;
    setChromeVisible(true);
    setIsZoomed(false);
  }, [chromeOpacity, dismissYAnim, panXAnim, panYAnim, scaleAnim]);

  useEffect(() => {
    setImageLoaded(false);
  }, [imageUri]);

  useEffect(() => {
    if (visible) {
      resetAllImmediate();
    }
    return () => {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
    };
  }, [visible, resetAllImmediate]);

  const clampPan = useCallback((x: number, y: number, scale: number) => {
    const { width, height } = viewportRef.current;
    const maxX = Math.max(0, ((scale - 1) * width) / 2);
    const maxY = Math.max(0, ((scale - 1) * height) / 2);
    return {
      x: clamp(x, -maxX, maxX),
      y: clamp(y, -maxY, maxY),
    };
  }, []);

  const animateToZoom = useCallback(
    (targetScale: number, targetPan = { x: 0, y: 0 }) => {
      const clampedScale = clamp(targetScale, MIN_SCALE, MAX_SCALE);
      const clampedPan =
        clampedScale <= 1.03 ? { x: 0, y: 0 } : clampPan(targetPan.x, targetPan.y, clampedScale);

      scaleRef.current = clampedScale;
      panRef.current = clampedPan;
      setIsZoomed(clampedScale > 1.05);

      Animated.parallel([
        Animated.spring(scaleAnim, {
          toValue: clampedScale,
          tension: 90,
          friction: 13,
          useNativeDriver: true,
        }),
        Animated.spring(panXAnim, {
          toValue: clampedPan.x,
          tension: 90,
          friction: 13,
          useNativeDriver: true,
        }),
        Animated.spring(panYAnim, {
          toValue: clampedPan.y,
          tension: 90,
          friction: 13,
          useNativeDriver: true,
        }),
      ]).start();
    },
    [clampPan, panXAnim, panYAnim, scaleAnim]
  );

  const handleToggleZoomButton = useCallback(() => {
    if (scaleRef.current > 1.15) {
      animateToZoom(1, { x: 0, y: 0 });
    } else {
      animateToZoom(DOUBLE_TAP_SCALE, { x: 0, y: 0 });
    }
  }, [animateToZoom]);

  const handleTap = useCallback(
    (pageX: number, pageY: number) => {
      const now = Date.now();
      const delta = now - lastTapAtRef.current;

      if (delta > 0 && delta < DOUBLE_TAP_DELAY_MS) {
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapAtRef.current = 0;

        if (scaleRef.current > 1.15) {
          animateToZoom(1, { x: 0, y: 0 });
        } else {
          const { width, height } = viewportRef.current;
          const offsetX = (width / 2 - pageX) * (DOUBLE_TAP_SCALE - 1);
          const offsetY = (height / 2 - pageY) * (DOUBLE_TAP_SCALE - 1);
          animateToZoom(DOUBLE_TAP_SCALE, { x: offsetX, y: offsetY });
        }
        return;
      }

      lastTapAtRef.current = now;
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
      }
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        setChromeShown(!chromeVisibleRef.current);
      }, DOUBLE_TAP_DELAY_MS + 10);
    },
    [animateToZoom, setChromeShown]
  );

  const dismissAnimated = useCallback(
    (directionSign: number) => {
      if (closingRef.current) return;
      closingRef.current = true;
      const travel = Math.max(viewportRef.current.height * 0.85, 420);
      Animated.timing(dismissYAnim, {
        toValue: directionSign * travel,
        duration: 155,
        useNativeDriver: true,
      }).start(() => {
        onClose();
      });
    },
    [dismissYAnim, onClose]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponderCapture: () => false,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt) => {
          const touches = evt.nativeEvent.touches || [];
          maxTouchesRef.current = touches.length;

          if (touches.length >= 2) {
            const metrics = getTouchMetrics(touches);
            if (metrics) {
              modeRef.current = 'pinch';
              pinchStartDistRef.current = Math.max(10, metrics.dist);
              pinchStartScaleRef.current = scaleRef.current;
              pinchStartPanRef.current = { ...panRef.current };
              pinchStartMidRef.current = { x: metrics.midX, y: metrics.midY };
              return;
            }
          }

          if (scaleRef.current > 1.05) {
            modeRef.current = 'pan';
            panOriginRef.current = {
              panX: panRef.current.x,
              panY: panRef.current.y,
              dx: 0,
              dy: 0,
            };
          } else {
            modeRef.current = 'idle';
            dismissOffsetRef.current = 0;
          }
        },
        onPanResponderMove: (evt, gs) => {
          const touches = evt.nativeEvent.touches || [];
          if (touches.length > maxTouchesRef.current) {
            maxTouchesRef.current = touches.length;
          }

          // Two-finger focal-point pinch
          if (touches.length >= 2) {
            const metrics = getTouchMetrics(touches);
            if (!metrics) return;

            if (modeRef.current !== 'pinch') {
              modeRef.current = 'pinch';
              pinchStartDistRef.current = Math.max(10, metrics.dist);
              pinchStartScaleRef.current = scaleRef.current;
              pinchStartPanRef.current = { ...panRef.current };
              pinchStartMidRef.current = { x: metrics.midX, y: metrics.midY };
              dismissYAnim.setValue(0);
              return;
            }

            const ratio = metrics.dist / pinchStartDistRef.current;
            const nextScale = clamp(pinchStartScaleRef.current * ratio, 0.85, MAX_SCALE + 0.35);
            const k = nextScale / Math.max(0.01, pinchStartScaleRef.current);

            const { width, height } = viewportRef.current;
            const fx = pinchStartMidRef.current.x - width / 2;
            const fy = pinchStartMidRef.current.y - height / 2;
            const mdX = metrics.midX - pinchStartMidRef.current.x;
            const mdY = metrics.midY - pinchStartMidRef.current.y;

            const rawPan = {
              x: fx * (1 - k) + pinchStartPanRef.current.x * k + mdX,
              y: fy * (1 - k) + pinchStartPanRef.current.y * k + mdY,
            };
            const bounded =
              nextScale > 1.02 ? clampPan(rawPan.x, rawPan.y, nextScale) : rawPan;

            scaleRef.current = nextScale;
            panRef.current = bounded;
            scaleAnim.setValue(nextScale);
            panXAnim.setValue(bounded.x);
            panYAnim.setValue(bounded.y);
            return;
          }

          // Smooth handoff if user lifts one finger while staying zoomed in
          if (modeRef.current === 'pinch') {
            if (scaleRef.current > 1.05 && touches.length === 1) {
              modeRef.current = 'pan';
              panOriginRef.current = {
                panX: panRef.current.x,
                panY: panRef.current.y,
                dx: gs.dx,
                dy: gs.dy,
              };
            }
            return;
          }

          // Single-finger pan when zoomed
          if (scaleRef.current > 1.05) {
            modeRef.current = 'pan';
            const deltaX = gs.dx - panOriginRef.current.dx;
            const deltaY = gs.dy - panOriginRef.current.dy;
            const nextPan = clampPan(
              panOriginRef.current.panX + deltaX,
              panOriginRef.current.panY + deltaY,
              scaleRef.current
            );
            panRef.current = nextPan;
            panXAnim.setValue(nextPan.x);
            panYAnim.setValue(nextPan.y);
            return;
          }

          // Smooth continuous swipe-to-dismiss at 1x (zero threshold snap)
          if (modeRef.current === 'dismiss') {
            dismissYAnim.setValue(gs.dy - dismissOffsetRef.current);
            return;
          }

          if (
            Math.abs(gs.dy) > DRAG_START_THRESHOLD &&
            Math.abs(gs.dy) > Math.abs(gs.dx) * 1.1
          ) {
            modeRef.current = 'dismiss';
            dismissOffsetRef.current = gs.dy >= 0 ? DRAG_START_THRESHOLD : -DRAG_START_THRESHOLD;
            dismissYAnim.setValue(gs.dy - dismissOffsetRef.current);
          }
        },
        onPanResponderRelease: (evt, gs) => {
          if (modeRef.current === 'pinch' || maxTouchesRef.current >= 2) {
            if (scaleRef.current < 1.05) {
              animateToZoom(1, { x: 0, y: 0 });
            } else if (scaleRef.current > MAX_SCALE) {
              animateToZoom(MAX_SCALE, panRef.current);
            } else {
              animateToZoom(scaleRef.current, panRef.current);
            }
            modeRef.current = 'idle';
            maxTouchesRef.current = 0;
            return;
          }

          if (modeRef.current === 'dismiss') {
            const effectiveDy = gs.dy - dismissOffsetRef.current;
            const absDy = Math.abs(effectiveDy);
            const absVy = Math.abs(gs.vy);
            if (absDy > DISMISS_DISTANCE || (absDy > 36 && absVy > DISMISS_VELOCITY)) {
              dismissAnimated(effectiveDy >= 0 ? 1 : -1);
            } else {
              Animated.spring(dismissYAnim, {
                toValue: 0,
                tension: 110,
                friction: 13,
                useNativeDriver: true,
              }).start();
            }
            modeRef.current = 'idle';
            maxTouchesRef.current = 0;
            return;
          }

          if (
            modeRef.current === 'idle' &&
            Math.hypot(gs.dx, gs.dy) < TAP_SLOP_PX &&
            evt.nativeEvent.changedTouches?.length
          ) {
            const touch = evt.nativeEvent.changedTouches[0];
            handleTap(touch.pageX, touch.pageY);
          } else if (modeRef.current === 'pan') {
            setIsZoomed(scaleRef.current > 1.05);
          }

          modeRef.current = 'idle';
          maxTouchesRef.current = 0;
        },
        onPanResponderTerminate: () => {
          if (modeRef.current === 'dismiss') {
            Animated.spring(dismissYAnim, {
              toValue: 0,
              tension: 110,
              friction: 13,
              useNativeDriver: true,
            }).start();
          }
          modeRef.current = 'idle';
          maxTouchesRef.current = 0;
        },
      }),
    [animateToZoom, clampPan, dismissAnimated, dismissYAnim, handleTap, panXAnim, panYAnim, scaleAnim]
  );

  const backdropOpacity = dismissYAnim.interpolate({
    inputRange: [-340, 0, 340],
    outputRange: [0.45, 1, 0.45],
    extrapolate: 'clamp',
  });

  const dismissScale = dismissYAnim.interpolate({
    inputRange: [-340, 0, 340],
    outputRange: [0.88, 1, 0.88],
    extrapolate: 'clamp',
  });

  const renderStatusIcon = () => {
    if (!isSender) return null;
    if (isFailed) return <AlertCircle size={13} color="#ffffff" />;
    if (isPending) return <Clock size={12} color="rgba(255,255,255,0.72)" />;
    if (isRead) return <CheckCheck size={14} strokeWidth={2.5} color={readReceiptColor} />;
    if (isDelivered) return <CheckCheck size={14} color="rgba(255,255,255,0.8)" />;
    return <Check size={14} color="rgba(255,255,255,0.72)" />;
  };

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      hardwareAccelerated
      statusBarTranslucent
      navigationBarTranslucent
      animationType="fade"
      onRequestClose={onClose}
    >
      <StatusBar hidden={!chromeVisible} barStyle="light-content" />
      <View style={styles.root} onLayout={handleRootLayout}>
        {/* Animated pure black backdrop */}
        <Animated.View
          pointerEvents="none"
          style={[styles.backdrop, { opacity: backdropOpacity }]}
        />

        {/* Single responder surface; inner image has pointerEvents="none" so Android Fabric never drops multi-touch */}
        <Animated.View
          {...panResponder.panHandlers}
          style={[
            styles.canvas,
            {
              transform: [{ translateY: dismissYAnim }, { scale: dismissScale }],
            },
          ]}
        >
          <Animated.View
            pointerEvents="none"
            renderToHardwareTextureAndroid
            shouldRasterizeIOS
            style={[
              styles.imageTransformWrap,
              {
                width: viewport.width,
                height: viewport.height,
                transform: [
                  { translateX: panXAnim },
                  { translateY: panYAnim },
                  { scale: scaleAnim },
                ],
              },
            ]}
          >
            <Image
              source={{ uri: imageUri }}
              style={styles.fullImage}
              contentFit="contain"
              cachePolicy="memory-disk"
              transition={120}
              onLoad={() => setImageLoaded(true)}
            />
          </Animated.View>

          {!imageLoaded && (
            <View style={styles.loaderOverlay} pointerEvents="none">
              <View style={styles.loaderPill}>
                <ActivityIndicator size="small" color="#ffffff" />
              </View>
            </View>
          )}
        </Animated.View>

        {/* Top floating header */}
        <Animated.View
          pointerEvents={chromeVisible ? 'box-none' : 'none'}
          style={[
            styles.topBar,
            {
              paddingTop: Math.max(insets.top, 16) + 6,
              opacity: chromeOpacity,
            },
          ]}
        >
          <View style={styles.topBarMeta} pointerEvents="none">
            <Text numberOfLines={1} style={styles.senderTitle}>
              {senderLabel}
            </Text>
            <View style={styles.subtitleRow}>
              <Text style={styles.timeSubtitle}>
                {formattedTime}
                {isEdited ? ' · edited' : ''}
              </Text>
              {renderStatusIcon()}
            </View>
          </View>

          <View style={styles.topActions}>
            <TouchableOpacity
              onPress={handleToggleZoomButton}
              activeOpacity={0.78}
              accessibilityLabel={isZoomed ? 'Zoom out' : 'Zoom in'}
              style={styles.glassIconBtn}
            >
              {isZoomed ? (
                <ZoomOut size={18} color="#ffffff" />
              ) : (
                <ZoomIn size={18} color="#ffffff" />
              )}
            </TouchableOpacity>
            {onReply && (
              <TouchableOpacity
                onPress={() => {
                  onClose();
                  onReply();
                }}
                activeOpacity={0.78}
                accessibilityLabel="Reply to photo"
                style={styles.glassIconBtn}
              >
                <CornerUpLeft size={18} color="#ffffff" />
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={onClose}
              activeOpacity={0.78}
              accessibilityLabel="Close image viewer"
              style={styles.glassIconBtn}
            >
              <X size={20} color="#ffffff" />
            </TouchableOpacity>
          </View>
        </Animated.View>

        {/* Bottom glass caption overlay */}
        {Boolean(caption?.trim()) && (
          <Animated.View
            pointerEvents={chromeVisible ? 'box-none' : 'none'}
            style={[
              styles.bottomBarWrap,
              {
                paddingBottom: Math.max(insets.bottom, 16) + 8,
                opacity: chromeOpacity,
              },
            ]}
          >
            <Pressable style={styles.captionGlassCard}>
              <ScrollView
                bounces={false}
                showsVerticalScrollIndicator={false}
                style={styles.captionScroll}
              >
                <Text style={styles.captionText}>{caption}</Text>
              </ScrollView>
            </Pressable>
          </Animated.View>
        )}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: '100%',
    height: '100%',
    backgroundColor: '#000000',
  },
  canvas: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  imageTransformWrap: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  fullImage: {
    width: '100%',
    height: '100%',
  },
  loaderOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loaderPill: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(18, 22, 32, 0.72)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.16)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 16,
    paddingBottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    backgroundColor: 'rgba(0, 0, 0, 0.48)',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.1)',
  },
  topBarMeta: {
    flex: 1,
    minWidth: 0,
  },
  senderTitle: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  subtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  timeSubtitle: {
    color: 'rgba(255,255,255,0.72)',
    fontSize: 12.5,
    fontWeight: '500',
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  glassIconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.2)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomBarWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 12,
    backgroundColor: 'rgba(0, 0, 0, 0.48)',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.08)',
  },
  captionGlassCard: {
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  captionScroll: {
    maxHeight: 150,
  },
  captionText: {
    color: '#f8fafc',
    fontSize: 14.5,
    lineHeight: 20.5,
    letterSpacing: 0.1,
  },
});
