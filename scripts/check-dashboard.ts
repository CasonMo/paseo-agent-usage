import assert from "node:assert/strict";
import type { DashboardPage } from "../shared/usage";
import {
  PAGE_ORDER,
  addCard,
  addPage,
  currentLayoutTrial,
  defaultDashboard,
  deletePage,
  moveCard,
  movePage,
  partsForCards,
  planTrialExit,
  projectTrialCards,
  removeCard,
  renamePage,
  resetAll,
  resetPage,
  sanitizeDashboard,
  splitRows,
  startLayoutTrial,
  toggleCardHidden,
  toggleCardSpan,
  updateLayoutTrial,
  visiblePageCards,
} from "../client/dashboard-model";

let config = defaultDashboard();
const tabs = ["overview", "composition", "efficiency", "rhythm", "sessions", "compare"];
assert.deepEqual(PAGE_ORDER, tabs);
assert.deepEqual(config.pages.map((page) => page.id), tabs);

const presets = [
  {
    id: "overview",
    cards: [
      ["overview:pulse", "pulse", "full"],
      ["overview:trend", "trend", "full"],
      ["overview:period", "periodCompare", "half"],
      ["overview:anomaly", "anomaly", "half"],
      ["overview:agents", "agentShare", "half"],
      ["overview:hosts", "hostCompare", "half"],
    ],
    wide: [1, 1, 2, 2],
    agentWide: [1, 1, 2],
    agentIds: ["overview:pulse", "overview:trend", "overview:period", "overview:anomaly"],
    aggregateParts: ["totals", "previousTotals", "agents", "series", "activeDays", "firstDay"],
    agentParts: ["totals", "previousTotals", "series", "activeDays", "firstDay"],
  },
  {
    id: "compare",
    cards: [
      ["compare:radar", "agentRadar", "full"],
      ["compare:period", "periodCompare", "half"],
      ["compare:coverage", "coverage", "half"],
      ["compare:cost", "cost", "half"],
      ["compare:budget", "budget", "half"],
    ],
    wide: [1, 2, 2],
    agentWide: [2],
    agentIds: ["compare:period", "compare:cost"],
    aggregateParts: ["totals", "previousTotals", "agents", "series", "activeDays", "monthToDate", "firstDay"],
    agentParts: ["totals", "previousTotals", "series"],
  },
  {
    id: "composition",
    cards: [
      ["composition:token", "tokenComposition", "full"],
      ["composition:model", "modelRank", "half"],
      ["composition:project", "projectRank", "half"],
      ["composition:treemap", "treemap", "full"],
      ["composition:agent-model", "agentModel", "full"],
      ["composition:project-agent", "projectAgent", "full"],
    ],
    wide: [1, 2, 1, 1, 1],
    agentWide: [1, 2],
    agentIds: ["composition:token", "composition:model", "composition:project"],
    aggregateParts: ["totals", "agents", "models", "projects", "agentModels", "projectAgents"],
    agentParts: ["totals", "models", "projects"],
  },
  {
    id: "efficiency",
    cards: [
      ["efficiency:cache-hit", "cacheHit", "half"],
      ["efficiency:cache-flow", "cacheFlow", "half"],
      ["efficiency:avg-request", "avgRequest", "half"],
      ["efficiency:io", "ioStructure", "half"],
      ["efficiency:quadrant", "efficiencyQuadrant", "full"],
      ["efficiency:cost", "cost", "full"],
      ["efficiency:cumulative", "cumulative", "full"],
    ],
    wide: [2, 2, 1, 1, 1],
    agentWide: [2, 2, 1, 1, 1],
    agentIds: [
      "efficiency:cache-hit", "efficiency:cache-flow", "efficiency:avg-request", "efficiency:io",
      "efficiency:quadrant", "efficiency:cost", "efficiency:cumulative",
    ],
    aggregateParts: ["totals", "agents", "series", "models"],
    agentParts: ["totals", "series", "models"],
  },
  {
    id: "rhythm",
    cards: [
      ["rhythm:activity", "activity", "full"],
      ["rhythm:calendar", "calendar", "full"],
      ["rhythm:hourly", "hourly", "half"],
      ["rhythm:weekday", "weekday", "half"],
      ["rhythm:punchcard", "punchcard", "full"],
      ["rhythm:time-agent", "timeAgent", "full"],
    ],
    wide: [1, 1, 2, 1, 1],
    agentWide: [1, 1, 2, 1],
    agentIds: ["rhythm:activity", "rhythm:calendar", "rhythm:hourly", "rhythm:weekday", "rhythm:punchcard"],
    aggregateParts: ["calendar", "hourOfWeek", "hourOfDay", "weekday", "agentHours", "sessionStarts"],
    agentParts: ["calendar", "hourOfWeek", "hourOfDay", "weekday", "sessionStarts"],
  },
  {
    id: "sessions",
    cards: [
      ["sessions:distribution", "sessionDistribution", "half"],
      ["sessions:top", "topSessions", "half"],
      ["sessions:scatter", "sessionScatter", "full"],
      ["sessions:swimlane", "swimlane", "full"],
      ["sessions:request-size", "requestSize", "half"],
      ["sessions:pace", "recentPace", "half"],
      ["sessions:table", "sessionTable", "full"],
      ["sessions:log", "requestLog", "full"],
    ],
    wide: [2, 1, 1, 2, 1, 1],
    agentWide: [2, 1, 1, 2, 1, 1],
    agentIds: [
      "sessions:distribution", "sessions:top", "sessions:scatter", "sessions:swimlane",
      "sessions:request-size", "sessions:pace", "sessions:table", "sessions:log",
    ],
    aggregateParts: ["sessionStats", "requestStats"],
    agentParts: ["sessionStats", "requestStats", "sessions", "sessionCount", "requests"],
  },
] as const;

const restored = sanitizeDashboard({
  version: 1,
  pages: [
    { id: "compare", builtin: true, customized: false, cards: [{ iid: "compare:coverage", card: "coverage", span: "full" }] },
    { id: "composition", builtin: true, cards: [{ iid: "composition:token", card: "tokenComposition", span: "half" }] },
    { id: "overview", builtin: true, customized: false, cards: [] },
    { id: "sessions", builtin: true, customized: false, cards: [{ iid: "sessions:scatter", card: "sessionScatter", span: "full" }] },
    { id: "rhythm", builtin: true, cards: [{ iid: "rhythm:calendar", card: "calendar", span: "full" }] },
    { id: "efficiency", builtin: true, customized: false, cards: [{ iid: "efficiency:cost", card: "cost", span: "half" }] },
  ],
});
assert.deepEqual(restored.pages.map((page) => page.id), ["compare", "composition", "overview", "sessions", "rhythm", "efficiency"]);
for (const expected of presets) {
  for (const dashboard of [config, restored]) {
    const page = dashboard.pages.find((candidate) => candidate.id === expected.id);
    assert.ok(page?.builtin && page.customized === false && !page.hidden, expected.id);
    const aggregate = visiblePageCards(page, "aggregate");
    const agent = visiblePageCards(page, "agent");
    assert.deepEqual(page.cards.map(({ iid, card, span }) => [iid, card, span]), expected.cards, expected.id);
    assert.deepEqual(aggregate, page.cards, `${expected.id} aggregate visibility`);
    assert.deepEqual(agent.map(({ iid }) => iid), expected.agentIds, `${expected.id} agent visibility`);
    for (const [cards, ids, widths] of [
      [aggregate, expected.cards.map(([iid]) => iid), expected.wide],
      [agent, expected.agentIds, expected.agentWide],
    ] as const) {
      const wide = splitRows(cards, false);
      assert.deepEqual(wide.map((row) => row.length), widths, `${expected.id} wide pairs`);
      assert.deepEqual(wide.flat().map(({ iid }) => iid), ids, `${expected.id} wide order`);
      assert.deepEqual(splitRows(cards, true).map((row) => row.map(({ iid }) => iid)), ids.map((iid) => [iid]), `${expected.id} narrow order`);
    }
    assert.deepEqual(partsForCards(aggregate, "aggregate"), expected.aggregateParts);
    assert.deepEqual(partsForCards(agent, "agent"), expected.agentParts);
  }
}

const edited: DashboardPage[] = [
  {
    id: "composition", builtin: true, customized: true,
    cards: [
      { iid: "composition:project", card: "projectRank", span: "full" },
      { iid: "composition:token", card: "tokenComposition", span: "half", hidden: true },
      { iid: "project-copy", card: "projectRank", span: "half" },
    ],
  },
  {
    id: "custom", builtin: false, name: "Synthetic",
    cards: [
      { iid: "second", card: "periodCompare", span: "full" },
      { iid: "hidden", card: "agentRadar", span: "half", hidden: true },
      { iid: "first", card: "periodCompare", span: "half" },
    ],
  },
  {
    id: "compare", builtin: true, customized: true, hidden: true,
    cards: [
      { iid: "compare:budget", card: "budget", span: "full" },
      { iid: "compare:period", card: "periodCompare", span: "half", hidden: true },
    ],
  },
  {
    id: "efficiency", builtin: true, customized: true,
    cards: [
      { iid: "efficiency:cost", card: "cost", span: "half" },
      { iid: "efficiency:cache-hit", card: "cacheHit", span: "full", hidden: true },
    ],
  },
  {
    id: "rhythm", builtin: true, customized: true,
    cards: [
      { iid: "rhythm:punchcard", card: "punchcard", span: "half" },
      { iid: "rhythm:activity", card: "activity", span: "half", hidden: true },
      { iid: "rhythm:weekday", card: "weekday", span: "full" },
    ],
  },
  {
    id: "sessions", builtin: true, customized: true,
    cards: [
      { iid: "sessions:log", card: "requestLog", span: "half" },
      { iid: "sessions:table", card: "sessionTable", span: "half", hidden: true },
      { iid: "log-copy", card: "requestLog", span: "full" },
    ],
  },
  {
    id: "custom-usage", builtin: false,
    cards: [
      { iid: "table-b", card: "sessionTable", span: "half" },
      { iid: "cost-hidden", card: "cost", span: "half", hidden: true },
      { iid: "table-a", card: "sessionTable", span: "full" },
    ],
  },
];
const preserved = sanitizeDashboard({ version: 1, pages: structuredClone(edited) });
assert.deepEqual(preserved.pages.slice(0, edited.length), edited);
const duplicates = visiblePageCards(preserved.pages[1]!, "aggregate");
assert.deepEqual(duplicates.map(({ iid }) => iid), ["second", "first"]);
assert.deepEqual(partsForCards(duplicates, "aggregate"), ["totals", "previousTotals"]);

const trialHost = { hostId: "synthetic", paseo: {}, queryClient: {} };
assert.deepEqual(startLayoutTrial(trialHost, preserved.pages[0]!, true)?.slots, [
  { iid: "composition:project", span: "full" }, { iid: "project-copy", span: "half" },
]);
const fixture = structuredClone(preserved);
fixture.pages[1]!.cards.push({ iid: "table", card: "sessionTable", span: "full" });
const normalNext = toggleCardSpan(fixture, "custom", "table");
const beforeTrial = structuredClone(normalNext);
const trialPage = normalNext.pages[1]!;
const visible = visiblePageCards(trialPage, "aggregate");
for (const source of [trialPage, trialPage.cards, ...trialPage.cards, visible]) Object.freeze(source);
const originalParts = ["totals", "previousTotals", "sessionStats"];
assert.deepEqual(partsForCards(visible, "aggregate"), originalParts);
assert.equal(startLayoutTrial(trialHost, trialPage, false), null);
assert.equal(startLayoutTrial(trialHost, { ...trialPage, hidden: true }, true), null);
assert.equal(startLayoutTrial(trialHost, { ...trialPage, cards: [] }, true), null);
const initial = startLayoutTrial(trialHost, trialPage, true);
assert.ok(initial);
assert.deepEqual(initial.slots, [
  { iid: "second", span: "full" }, { iid: "first", span: "half" }, { iid: "table", span: "half" },
]);
assert.equal(updateLayoutTrial(initial, { type: "adjust", iid: "second", change: -1 }), initial);
assert.equal(updateLayoutTrial(initial, { type: "adjust", iid: "hidden", change: 1 }), initial);
assert.equal(updateLayoutTrial(initial, { type: "adjust", iid: "hidden", change: "span" }), initial);
const down = { type: "adjust", iid: "second", change: 1 } as const;
const once = updateLayoutTrial(initial, down);
assert.deepEqual(once.slots.map(({ iid }) => iid), ["first", "second", "table"]);
const twice = updateLayoutTrial(once, down);
assert.deepEqual(twice.slots.map(({ iid }) => iid), ["first", "table", "second"]);
assert.equal(updateLayoutTrial(twice, down), twice);
assert.deepEqual(updateLayoutTrial(twice, { ...down, change: -1 }), once);
const resized = updateLayoutTrial(twice, { type: "adjust", iid: "first", change: "span" });
const preview = updateLayoutTrial(resized, { type: "preview" });
assert.ok(preview.preview && !resized.preview);
const projected = projectTrialCards(visible, preview);
assert.deepEqual(projected, [
  { iid: "first", card: "periodCompare", span: "full" },
  { iid: "table", card: "sessionTable", span: "half" },
  { iid: "second", card: "periodCompare", span: "full" },
]);
assert.deepEqual(partsForCards(projected, "aggregate"), originalParts);
assert.equal(updateLayoutTrial(preview, { ...down, change: -1 }), preview);
assert.deepEqual(updateLayoutTrial(preview, { type: "back" }), resized);

const exitContext = {
  host: trialHost, page: trialPage, canEdit: true, cards: visible,
  pages: normalNext.pages.map((page) => ({ page })),
  availableAgents: [{ id: "codex" }, { id: "pi" }],
};
const cancel = { kind: "cancel" } as const;
const switchPage = { kind: "page", pageId: "overview" } as const;
const settings = { kind: "settings" } as const;
const agent = { kind: "agent", agentId: "codex" } as const;
const missingAgent = { ...exitContext, availableAgents: [{ id: "pi" }] };
assert.equal(planTrialExit(resized, { type: "leave", intent: agent }, missingAgent), null);
assert.equal(planTrialExit(resized, { type: "leave", intent: { kind: "page", pageId: "custom" } }, exitContext), null);
for (const intent of [cancel, switchPage, settings, agent]) {
  const request = { type: "leave", intent } as const;
  const direct = { trial: null, navigate: intent.kind === "cancel" ? null : intent };
  if (intent.kind !== "cancel") assert.deepEqual(planTrialExit(null, request, exitContext), direct);
  assert.deepEqual(planTrialExit(initial, request, exitContext), direct);
  assert.deepEqual(planTrialExit(updateLayoutTrial(initial, { type: "preview" }), request, exitContext), direct);
  for (const source of [resized, preview]) {
    const pending = planTrialExit(source, request, exitContext);
    assert.ok(pending?.trial);
    assert.equal(pending.navigate, null);
    const confirmation = pending.trial;
    assert.deepEqual(confirmation, { ...source, leaving: intent });
    assert.equal(updateLayoutTrial(confirmation, { ...down, change: -1 }), confirmation);
    for (const repeat of [cancel, switchPage, settings, agent, { kind: "agent", agentId: "pi" }] as const) {
      assert.equal(planTrialExit(confirmation, { type: "leave", intent: repeat }, exitContext), null);
    }
    const resume = { type: "continue", confirmation } as const;
    const discard = { type: "discard", confirmation } as const;
    const continued = planTrialExit(confirmation, resume, exitContext)!;
    const resumedTrial = intent.kind === "page" || intent.kind === "cancel" ? resized : source;
    assert.deepEqual(continued, { trial: resumedTrial, navigate: null });
    assert.deepEqual(projectTrialCards(visible, continued.trial), projected);
    assert.equal(planTrialExit(continued.trial, discard, exitContext), null);
    const reopened = planTrialExit(continued.trial, request, exitContext)!.trial;
    assert.ok(reopened && reopened !== confirmation);
    assert.equal(planTrialExit(reopened, discard, exitContext), null);
    assert.equal(planTrialExit(reopened, resume, exitContext), null);
    const discarded = planTrialExit(confirmation, discard, exitContext)!;
    assert.deepEqual(discarded, direct);
    assert.equal(projectTrialCards(visible, discarded.trial), visible);
    assert.equal(planTrialExit(discarded.trial, discard, exitContext), null);
    for (const stale of [
      { host: { ...trialHost, hostId: "other" } }, { host: { ...trialHost, paseo: {} } },
      { host: { ...trialHost, queryClient: {} } }, { canEdit: false },
      { page: { ...trialPage, cards: [...trialPage.cards].reverse() } },
    ]) {
      assert.equal(planTrialExit(confirmation, discard, { ...exitContext, ...stale }), null);
    }
    if (intent.kind === "agent" || intent.kind === "page") {
      const invalid = intent.kind === "agent" ? missingAgent : { ...exitContext, pages: [] };
      const retained = planTrialExit(confirmation, discard, invalid)!;
      assert.deepEqual(retained, { trial: source, navigate: null });
      assert.equal(planTrialExit(retained.trial, discard, exitContext), null);
    }
  }
}
assert.deepEqual(normalNext, beforeTrial, "the existing normal edit keeps its own order, widths and hidden cards");
assert.deepEqual(visible, visiblePageCards(beforeTrial.pages[1]!, "aggregate"));
assert.deepEqual(partsForCards(visible, "aggregate"), originalParts);

assert.equal(currentLayoutTrial(preview, { ...trialHost }, structuredClone(trialPage), true), preview);
assert.equal(currentLayoutTrial(preview, trialHost, trialPage, false), null);
assert.equal(currentLayoutTrial(preview, trialHost, null, true), null);
for (const change of [{ hostId: "other" }, { paseo: {} }, { queryClient: {} }]) {
  assert.equal(currentLayoutTrial(preview, { ...trialHost, ...change }, trialPage, true), null);
}
for (const changed of [
  { ...trialPage, id: "other" },
  { ...trialPage, hidden: true },
  { ...trialPage, cards: [...trialPage.cards].reverse() },
  { ...trialPage, cards: trialPage.cards.map((card) => card.iid === "first" ? { ...card, card: "trend" } : card) },
  toggleCardSpan(normalNext, "custom", "second").pages[1]!,
  toggleCardHidden(normalNext, "custom", "hidden").pages[1]!,
]) {
  const invalidated = currentLayoutTrial(preview, trialHost, changed, true);
  assert.equal(invalidated, null);
  const live = visiblePageCards(changed, "aggregate");
  assert.equal(projectTrialCards(live, invalidated), live);
  assert.equal(currentLayoutTrial(invalidated, trialHost, trialPage, true), null);
}

config = addCard(config, "overview", "cost");
const overview = config.pages.find((page) => page.id === "overview");
assert.equal(overview?.cards.length, 7);
assert.equal(overview?.customized, true);
const added = overview?.cards.at(-1);
assert.ok(added);
assert.equal(added.card, "cost");
assert.equal(added.span, "half", "cost stays half width outside the efficiency preset");

config = moveCard(config, "overview", added.iid, -1);
assert.equal(config.pages.find((page) => page.id === "overview")?.cards.at(-2)?.iid, added.iid);
config = toggleCardSpan(config, "overview", added.iid);
assert.equal(config.pages.find((page) => page.id === "overview")?.cards.find((card) => card.iid === added.iid)?.span, "full");
config = toggleCardHidden(config, "overview", added.iid);
assert.equal(config.pages.find((page) => page.id === "overview")?.cards.find((card) => card.iid === added.iid)?.hidden, true);
assert.equal(visiblePageCards(config.pages[0]!, "aggregate").some((card) => card.iid === added.iid), false);

config = addPage(config, "成本审计", "overview");
const custom = config.pages.at(-1);
assert.ok(custom);
assert.equal(custom.builtin, false);
assert.equal(custom.cards.length, 6);
assert.notEqual(custom.cards[0]?.iid, added.iid, "duplicated cards get new ids");
config = renamePage(config, custom.id, "成本复盘");
assert.equal(config.pages.at(-1)?.name, "成本复盘");
config = movePage(config, custom.id, -1);
assert.equal(config.pages.at(-2)?.id, custom.id);
assert.equal(deletePage(config, "overview").pages.some((page) => page.id === "overview"), true, "preset pages cannot be deleted");
config = deletePage(config, custom.id);
assert.equal(config.pages.some((page) => page.id === custom.id), false);

config = resetPage(config, "overview");
assert.equal(config.pages.find((page) => page.id === "overview")?.cards.length, 6);
assert.equal(config.pages.find((page) => page.id === "overview")?.customized, false);

const sanitized = sanitizeDashboard(JSON.parse(JSON.stringify(config)));
assert.equal(sanitized.pages.length, 6);
assert.deepEqual(splitRows(sanitized.pages[0]!.cards.slice(0, 5), false).map((row) => row.length), [1, 1, 2, 1]);
assert.equal(visiblePageCards(sanitized.pages[0]!, "agent").length, 4);
assert.equal(resetAll(sanitized).pages.length, 6);
assert.equal(splitRows(sanitized.pages[0]!.cards, true).every((row) => row.length === 1), true);

console.log("dashboard checks passed");
