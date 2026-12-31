export const CARD_GAP = 12;
export const CONTROL_TARGET = { minWidth: 44, minHeight: 44 } as const;

export function dashboardLayout(width: number) {
  const wide = width >= 768;
  const ultra = width >= 1100;
  return { cardColumns: wide ? 2 : 1, metricColumns: ultra ? 5 : wide ? 4 : width >= 360 ? 2 : 1 } as const;
}

export function cardSlotStyle(columns: 1 | 2, span: "full" | "half") {
  return {
    flexBasis: columns === 2 && span === "half" ? "48%" : "100%",
    flexGrow: 1,
    flexShrink: 0,
    minWidth: 0,
  } as const;
}

export interface ChartBucket {
  key: string;
  sourceKeys?: readonly string[];
}

export function chartPointKey(point: ChartBucket, anchor: string | null) {
  return anchor !== null && point.sourceKeys?.includes(anchor) ? anchor : point.key;
}

export function chartPointIndex(points: readonly ChartBucket[], anchor: string | null) {
  if (anchor === null) return null;
  const index = points.findIndex((point) => chartPointKey(point, anchor) === anchor);
  return index < 0 ? null : index;
}

export interface FocusedPoint {
  key: string;
  ref(node: object | null): void;
  blur(): void;
}

export function createCardFocus(setPoint: (point: FocusedPoint | null) => void) {
  let owner: FocusedPoint | null = null;
  let detached = false;

  return {
    focus(key: string) {
      const point: FocusedPoint = {
        key,
        ref(node) {
          if (owner !== point) return;
          const missing = node === null;
          if (missing === detached) return;
          detached = missing;
          setPoint(missing ? null : point);
        },
        blur() {
          if (owner !== point || detached) return;
          owner = null;
          setPoint(null);
        },
      };
      detached = false;
      owner = point;
      setPoint(point);
    },
    restoreIfLost(restore: () => void) {
      if (!detached) return;
      detached = false;
      owner = null;
      restore();
    },
  };
}
