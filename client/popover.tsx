import { useEffect, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, View, type StyleProp, type ViewStyle } from "react-native";
import { RADIUS, cardShadow, type Theme } from "./ui-kit";
import { listenForEscape } from "./web";

export interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PopoverPlacement {
  anchor: AnchorRect;
  panelWidth: number;
  screenWidth: number;
  screenHeight: number;
}

const EDGE = 8;
const GAP = 6;
const MIN_HEIGHT = 120;

export function popoverFrame(placement: PopoverPlacement, estimatedHeight: number) {
  const { anchor, panelWidth, screenWidth, screenHeight } = placement;
  const maxLeft = screenWidth > 0 ? screenWidth - panelWidth - EDGE : anchor.x;
  const left = Math.max(EDGE, Math.min(anchor.x, Math.max(EDGE, maxLeft)));
  const top = anchor.y + anchor.height + GAP;
  const below = screenHeight > 0 ? screenHeight - top - EDGE : estimatedHeight;
  const above = anchor.y - GAP - EDGE;
  const flipped = screenHeight > 0 && below < estimatedHeight && above > below;
  return {
    left,
    top: flipped ? undefined : top,
    bottom: flipped ? screenHeight - anchor.y + GAP : undefined,
    maxHeight: screenHeight > 0 ? Math.max(MIN_HEIGHT, flipped ? above : below) : undefined,
  };
}

export function AnchoredPopover({ theme, placement, estimatedHeight, onClose, contentStyle, children }: {
  theme: Theme;
  placement: PopoverPlacement;
  estimatedHeight: number;
  onClose: () => void;
  contentStyle?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const frame = popoverFrame(placement, estimatedHeight);
  useEffect(() => listenForEscape(Platform.OS, onClose), [onClose]);
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, zIndex: 101, elevation: 30 }}>
      <Pressable accessible={false} onPress={onClose} style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }} />
      <View
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={{
          position: "absolute",
          left: frame.left,
          top: frame.top,
          bottom: frame.bottom,
          width: placement.panelWidth,
          maxHeight: frame.maxHeight,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: RADIUS.card,
          overflow: "hidden",
          ...cardShadow(theme),
        }}
      >
        <ScrollView bounces={false} contentContainerStyle={[{ padding: 6, gap: 2 }, contentStyle]}>
          {children}
        </ScrollView>
      </View>
    </View>
  );
}
