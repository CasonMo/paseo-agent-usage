import assert from "node:assert/strict";
import { test } from "node:test";
import { CARD_GAP, CONTROL_TARGET, cardSlotStyle, chartPointIndex, chartPointKey, createCardFocus, dashboardLayout, type FocusedPoint } from "../client/dashboard-ui";
import { niceScale } from "../client/ui-kit";
import { buttonPressProps, focusCardHelp } from "../client/web";

test("content-width breakpoints are inclusive without rounding up at fractional zoom", () => {
  for (const [width, metrics, cards] of [
    [0, 1, 1],
    [359, 1, 1], [359.75, 1, 1], [360, 2, 1], [361, 2, 1],
    [767, 2, 1], [767.75, 2, 1], [768, 4, 2], [769, 4, 2], [1099, 4, 2], [1100, 5, 2], [1536, 5, 2],
  ]) {
    assert.deepStrictEqual(dashboardLayout(width), { metricColumns: metrics, cardColumns: cards }, `width ${width}`);
  }
});

test("full cards span the grid and only two half cards fit side by side with the gap", () => {
  for (const width of [359, 360, 361, 767, 768, 769, 1536]) {
    const { cardColumns } = dashboardLayout(width);
    assert.equal(cardSlotStyle(cardColumns, "full").flexBasis, "100%");
    const half = cardSlotStyle(cardColumns, "half");
    if (width < 768) {
      assert.equal(half.flexBasis, "100%");
    } else {
      const basis = width * Number.parseFloat(half.flexBasis) / 100;
      assert.ok(2 * basis + CARD_GAP <= width);
      assert.ok(3 * basis + 2 * CARD_GAP > width);
      assert.equal(half.flexGrow, 1);
      assert.equal(half.flexShrink, 0);
    }
  }
  assert.equal(dashboardLayout(378).metricColumns, 2);
});

function buttonFixture(disabled = false) {
  const actions: string[] = [];
  const props = buttonPressProps("web", disabled, () => actions.push("press"), () => actions.push("dismiss"));
  function stroke(key: string, repeats = 0) {
    for (let step = 0; step <= repeats + 1; step++) {
      const released = step === repeats + 1;
      const capture = released ? props.onKeyUpCapture : props.onKeyDownCapture;
      let prevented = false;
      let stopped = false;
      capture?.({
        key,
        type: released ? "keyup" : "keydown",
        repeat: !released && step > 0,
        currentTarget: {
          click() {
            assert.ok(prevented && stopped);
            actions.push("click");
            props.onPress?.();
          },
        },
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
      });
      assert.equal(prevented, !disabled);
      assert.equal(stopped, !disabled);
    }
  }
  return { actions, stroke, press: props.onPress };
}

test("held Enter and Space each route through one click and one press", () => {
  assert.ok(CONTROL_TARGET.minWidth >= 44 && CONTROL_TARGET.minHeight >= 44);
  for (const key of ["Enter", " "]) {
    const button = buttonFixture();
    button.stroke(key, 5);
    assert.deepStrictEqual(button.actions, ["click", "press"]);
  }
});

test("two independent strokes without a delay activate twice; a disabled button never activates", () => {
  for (const key of ["Enter", " "]) {
    const button = buttonFixture();
    button.stroke(key);
    button.stroke(key);
    assert.deepStrictEqual(button.actions, ["click", "press", "click", "press"]);
    const disabled = buttonFixture(true);
    disabled.stroke(key, 3);
    disabled.press?.();
    assert.deepStrictEqual(disabled.actions, []);
  }
});

test("Escape only dismisses; pointer and native presses keep their own input", () => {
  const button = buttonFixture();
  button.stroke("Escape", 3);
  assert.deepStrictEqual(button.actions, ["dismiss"]);
  button.press?.();
  assert.deepStrictEqual(button.actions, ["dismiss", "press"]);
  const native = buttonPressProps("ios", false, () => button.actions.push("native"));
  assert.equal(native.onKeyDownCapture, undefined);
  assert.equal(native.onKeyUpCapture, undefined);
  native.onPress?.();
  assert.deepStrictEqual(button.actions, ["dismiss", "press", "native"]);
});

test("Tab, unrelated keys, shortcuts and unhandled Escape do not consume input", () => {
  const unexpected = () => assert.fail("unexpected key action");
  const props = buttonPressProps("web", false, unexpected);
  for (const type of ["keydown", "keyup"]) {
    const capture = type === "keydown" ? props.onKeyDownCapture : props.onKeyUpCapture;
    const event = { type, currentTarget: { click: unexpected }, preventDefault: unexpected, stopPropagation: unexpected };
    for (const key of ["Tab", "ArrowDown", "a", "Escape"]) capture?.({ ...event, key });
    capture?.({ ...event, key: "Enter", defaultPrevented: true });
    capture?.({ ...event, key: " ", ctrlKey: true });
  }
});

test("resampling retains the focused source key on exactly one covering bucket, not at the old index", () => {
  const fine = ["01", "02", "03", "04", "05", "06"].map((key) => ({ key, label: "same" }));
  const coarse = [
    { key: "01", sourceKeys: ["01", "02"] },
    { key: "03", sourceKeys: ["03", "04"] },
    { key: "05", sourceKeys: ["05", "06"] },
  ];
  assert.equal(chartPointIndex(fine, "02"), 1);
  assert.equal(chartPointIndex(coarse, "02"), 0);
  assert.deepStrictEqual(coarse.map((point) => chartPointKey(point, "02")), ["02", "03", "05"]);
  assert.deepStrictEqual(coarse.map((point) => chartPointKey(point, null)), ["01", "03", "05"]);
  assert.equal(chartPointIndex(fine, chartPointKey(coarse[0], "02")), 1);
  assert.equal(chartPointIndex(coarse, "06"), 2);
  assert.equal(chartPointIndex(coarse, "01"), 0);
});

function cardFixture() {
  const body = {};
  const ownerDocument = { activeElement: body, body, hasFocus: () => true };
  const state: { point: FocusedPoint | null; transfers: number } = { point: null, transfers: 0 };
  const help = { focus: () => { state.transfers++; }, ownerDocument };
  const card = createCardFocus((point) => { state.point = point; });
  function focus(key: string) {
    card.focus(key);
    const point = state.point;
    assert.ok(point);
    point.ref({});
    return point;
  }
  function commit(target: typeof help | null = help) {
    card.restoreIfLost(() => focusCardHelp("web", target));
  }
  return { state, ownerDocument, focus, commit };
}

test("missing time key: reattachment cancels loss and stale refs cannot displace the new owner", () => {
  const gap = [{ key: "01", sourceKeys: ["01", "03"] }, { key: "04" }];
  assert.equal(chartPointIndex(gap, "02"), null);
  const frame = cardFixture();
  const original = frame.focus("02");
  original.ref(null);
  original.ref({});
  frame.commit();
  assert.equal(frame.state.point, original);
  const next = frame.focus("04");
  original.ref(null);
  original.blur();
  frame.commit();
  assert.equal(frame.state.point, next);
  assert.equal(frame.state.transfers, 0);
});

test("cache write drops to zero: trend removal followed by blur returns focus exactly once", () => {
  const frame = cardFixture();
  const trend = frame.focus("02");
  trend.ref(null);
  trend.blur();
  assert.equal(frame.state.point, null);
  assert.equal(frame.state.transfers, 0);
  frame.commit();
  assert.equal(frame.state.transfers, 1);
  trend.ref(null);
  frame.commit();
  assert.equal(frame.state.transfers, 1);
});

test("cache read drops to zero: replacing the whole body without blur only targets its own help", () => {
  const frame = cardFixture();
  const other = cardFixture();
  const point = frame.focus("02");
  point.ref(null);
  other.commit();
  frame.commit();
  frame.commit();
  assert.equal(frame.state.transfers, 1);
  assert.equal(other.state.transfers, 0);
});

test("cumulative chart empty: a metric focus transfer cancels fallback, a subsequent removal can recover", () => {
  const frame = cardFixture();
  const first = frame.focus("02");
  first.blur();
  first.ref(null);
  frame.commit();
  assert.equal(frame.state.transfers, 0);
  const second = frame.focus("02");
  first.ref(null);
  first.blur();
  frame.commit();
  assert.equal(frame.state.point, second);
  assert.equal(frame.state.transfers, 0);
  second.ref(null);
  frame.commit();
  assert.equal(frame.state.transfers, 1);
});

test("another control, an inactive window or an unmounted card suppresses recovery without a deferred retry", () => {
  for (const reason of ["other control", "window blur", "card unmount"]) {
    const frame = cardFixture();
    frame.focus("02").ref(null);
    if (reason === "other control") frame.ownerDocument.activeElement = {};
    if (reason === "window blur") frame.ownerDocument.hasFocus = () => false;
    frame.commit(reason === "card unmount" ? null : undefined);
    frame.ownerDocument.activeElement = frame.ownerDocument.body;
    frame.ownerDocument.hasFocus = () => true;
    frame.commit();
    assert.equal(frame.state.transfers, 0, reason);
  }
});

test("axis ticks round the peak up to whole steps so the labels read as round numbers", () => {
  assert.deepStrictEqual(niceScale(6.68e9), { max: 8e9, ticks: [0, 2e9, 4e9, 6e9, 8e9] });
  assert.deepStrictEqual(niceScale(10e9), { max: 16e9, ticks: [0, 4e9, 8e9, 12e9, 16e9] });
  assert.deepStrictEqual(niceScale(98), { max: 160, ticks: [0, 40, 80, 120, 160] });
  assert.deepStrictEqual(niceScale(7.1, 2), { max: 8, ticks: [0, 4, 8] });
  for (const [value, steps] of [[0.4, 4], [7, 4], [97, 4], [987654, 4], [6.68e9, 4], [3, 2], [0, 4]] as const) {
    const { max, ticks } = niceScale(value, steps);
    assert.ok(max >= value, `covers ${value}`);
    assert.equal(ticks.length, steps + 1);
    assert.equal(ticks[0], 0);
    assert.equal(ticks[ticks.length - 1], max);
  }
});
