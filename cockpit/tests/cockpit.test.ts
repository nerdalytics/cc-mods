import type { AgentInfo, AgentStatus, CommandRunResult, ConfigRow, ConfigValue, FsStat, On, ProcessRunResult, SessionContextBreakdown, SessionContextUsage, SessionRateLimit, TurnUsage } from "claude-code";
import { describe, type Engine, expect, type FoundElement, type Mounted, type MockClock, mock, test as kitTest, type TestRest } from "claude-code/testing";
import type { StatusCredits } from "../types";
import { timeoutMs } from "./machine.local.ts";

// The host has a console too, which the API's globals leave out.
declare const console: { log: (...data: unknown[]) => void };
// The tests run in a random order, so one that counts on another's leftovers fails. The kit has no shuffle and the host
// no environment to pass a seed in: the log names each run's seed.
const seed = Math.floor(Math.random() * 2 ** 32); // a logged seed here replays its order
const queued: [string, TestRest][] = [];
const test = (name: string, ...rest: TestRest) => void queued.push([name, rest]);
// A seeded generator of [0, 1), an LCG, so an order replays.
function shuffled<T>(items: T[]): T[] {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
  return items;
}

// A prompt typed at the composer, as the person sends one.
const typeAtComposer = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: "composer" } });
// What the host hands a pane and a band besides the mod's own props.
const SITE = { scroll: { offset: 0, bodyRows: 24 }, view: {} };
// A drawn element, or the tree a Client's module drew, as findAll hands it back: its children are elements and strings.
type Drawn = { props: Record<string, unknown>; children: unknown[] };
const isDrawn = (node: unknown): node is Drawn => typeof node === "object" && node !== null && "props" in node && "children" in node;
const elements = (nodes: readonly unknown[]): Drawn[] => nodes.filter(isDrawn);
// The text a drawn tree spells; a one-glyph Text reads as that glyph.
const flat = (node: unknown): string => (typeof node === "string" ? node : isDrawn(node) ? node.children.map(flat).join("") : "");
// Which halves of each ▀ cell are lit: B both, T the top (the glyph colour), U the bottom (the background), _ neither.
// A dim half is #373a48.
const litCells = (cells: readonly unknown[]): string =>
  elements(cells)
    .map(({ props }) => {
      const top = props.color !== "#373a48";
      const bottom = props.backgroundColor !== "#373a48";
      return top && bottom ? "B" : top ? "T" : bottom ? "U" : "_";
    })
    .join("");
const glyph = (text: FoundElement): unknown => text.children[0] ?? text.text;
// A drawn part's props; a Text drawn with no props comes back without them.
const propsOf = (part: unknown): Record<string, unknown> => (typeof part === "object" && part !== null && "props" in part && typeof part.props === "object" && part.props !== null ? { ...part.props } : {});
// The colours pane's lines in order: a heading by its text, a field by its Input's key and value, then with `labelled`
// its label, the one Text drawn with no props.
async function colourLines(ui: { drawn: () => Promise<unknown> }, labelled = true): Promise<string[]> {
  const drawn = await ui.drawn();
  return (isDrawn(drawn) ? drawn.children : []).flatMap((node): string[] => {
    const props = /"type":"Input","props":(\{[^}]*\})/.exec(JSON.stringify(node))?.[1];
    const input: unknown = props === undefined ? undefined : JSON.parse(props);
    const label = /"type":"Text","children":\["([^"]*)"\]/.exec(JSON.stringify(node))?.[1];
    if (typeof input === "object" && input !== null && "key" in input && "value" in input) return [labelled ? `${input.key}=${input.value} ${label}` : `${input.key}=${input.value}`];
    return isDrawn(node) && node.props.bold === true ? [flat(node)] : [];
  });
}
// What the explanation line shows in its flow, the hidden explanations laid over it left out.
const shownIn = (line: FoundElement) => elements(line.children).filter((child) => child.props.position !== "absolute").map(flat).join("");
// The ten tags an explanation stands behind, by the scope each joins and the key its Box draws with.
const EXPLAINED = [["limit_7d", "seven_day"], ["limit_5h", "five_hour"], ["context", "context"], ["turns", "turns"], ["agent_turns", "agent_turns"], ["tokens", "tokens"], ["agents", "agents"], ["cache", "cache"], ["cache_hits", "cache_hits"], ["agent_cache_hits", "agent_cache_hits"]] as const;
// A tag's keyed Box as drawn, its hover included, which FoundElement.props leaves out.
const drawnTag = async (ui: { findAll: Mounted["findAll"] }, key: string) => {
  for (const box of await ui.findAll({ type: "Box" })) {
    const tag = elements(box.children).find((child) => child.props.key === key);
    if (tag) return tag;
  }
  throw new Error(`the ${key} tag did not draw`);
};
// The hover group a drawn Box joins.
const scopeOf = (node: object): unknown => {
  const hover: unknown = "hover" in node ? node.hover : undefined;
  return typeof hover === "object" && hover !== null && "scope" in hover ? hover.scope : undefined;
};
// The explanation line's explanations: the Boxes laid over it, after what it shows in its flow.
const explanationsIn = async (ui: { find: Mounted["find"] }) => elements(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line").children).filter((child) => child.props.position === "absolute");
// What a hover would reveal in the explanation line's flow: the Boxes in it hidden until a tag's scope is hovered.
const revealedInFlow = async (ui: { find: Mounted["find"] }) => leaves(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line").children).filter((child) => child.props.position !== "absolute" && child.props.display === "none");
// The explanation line as one row: a height of 1, nothing in its flow that a hover reveals, and one Text in each explanation.
async function expectOneRow(ui: { find: Mounted["find"] }): Promise<void> {
  const line = must(await ui.find({ type: "Box", key: "explain" }), "the explanation line");
  expect([line.props.height, line.props.minHeight]).toEqual([1, undefined]);
  expect(await revealedInFlow(ui)).toEqual([]);
  for (const explanation of await explanationsIn(ui)) expect(elements(explanation.children)).toHaveLength(1);
}
// One tag's explanation as the explanation line holds it, hidden or not.
const explanationOf = async (ui: { find: Mounted["find"] }, tag: string) => flat((await explanationsIn(ui)).find((e) => scopeOf(e) === `explain-${tag}`));
// The rows of tags: the wrapping Boxes with a gap between their tags, not the offer lines, which wrap with none.
const tagRows = async (ui: { findAll: Mounted["findAll"] }) => (await ui.findAll({ type: "Box" })).filter((b) => b.props.flexWrap === "wrap" && b.props.columnGap !== undefined);
// An element with no children of its own (a spacer, a blank line) is drawn with its props alone.
const leaves = (nodes: readonly unknown[]) => nodes.filter((node): node is { props: Record<string, unknown> } => typeof node === "object" && node !== null && "props" in node);
// An AbovePrompt mount draws the whole band: every plugin's row stacked, each marked with its part. The mod's row, whose
// children are its lines; none when it drew no row.
const modRow = (band: unknown) =>
  isDrawn(band) ? elements(band.children).find((row) => "part" in row && typeof row.part === "object" && row.part !== null && "plugin" in row.part && row.part.plugin === "cockpit") : undefined;
// What a row draws, a spacer run as "<n" for the shares it grows by, any other part as its text, and the columns after
// each as "_n": the gaps, and the column between a tag's parts. A gap at the row's start is a Box of its own.
const rowSpelled = (row: FoundElement | undefined) =>
  leaves(row?.children ?? []).flatMap(({ props, ...part }) => {
    const pad = typeof props.paddingRight === "number" && props.paddingRight > 0 ? [`_${props.paddingRight}`] : [];
    if (typeof props.width === "number") return [`_${props.width}`];
    return [typeof props.flexGrow === "number" ? `<${props.flexGrow}` : flat({ props, ...part }).trim(), ...pad];
  });
// The layout option's rows as by default, and a layout with one row in place of its default. The git row draws above
// the prompt, the status row and the offers under it.
const GIT = "folders,gap-1,branch,gap-1,worktree,gap-1,pr,gap-1,review,gap-1,comments,gap-1,sync,gap-1,conflict,gap-1,checks,gap-1,changes";
const STATUS = "model,gap-1,limit_7d,gap-1,limit_5h,gap-1,credits,gap-1,context,gap-1,turns,gap-1,agent_turns,gap-1,tokens,gap-1,agents,gap-1,cache,gap-1,cache_hits,gap-1,agent_cache_hits";
const withGit = (row: string, hidden = "") => `${row};prompt;${STATUS};fresh;compact;explain${hidden ? `;hidden;${hidden}` : ""}`;
const withStatus = (row: string, hidden = "") => `${GIT};prompt;${row};fresh;compact;explain${hidden ? `;hidden;${hidden}` : ""}`;
// A query the test counts on finding.
function must<T>(found: T | undefined, what: string): T {
  if (found === undefined) throw new Error(`${what} did not draw`);
  return found;
}
// A summary breakdown for a window and what is in it; auto-compaction starts at `threshold`, or is off when none is given.
// The mod reads the threshold, whether it is on, and the raw window; the rest fills the type as its docs define it.
const breakdownOf = (window: number, used: number, threshold?: number) =>
  ({
    categories: [],
    totalTokens: used,
    maxTokens: window,
    rawMaxTokens: window,
    autocompactSource: "model-default",
    percentage: Math.round((used * 100) / window),
    gridRows: [],
    model: "claude-opus-5-5",
    memoryFiles: [],
    mcpTools: [],
    agents: [],
    ...(threshold === undefined ? { isAutoCompactEnabled: false } : { isAutoCompactEnabled: true, autoCompactThreshold: threshold }),
    apiUsage: null,
  }) satisfies SessionContextBreakdown;
// A subagent of the main loop, started at START, that has made no request yet. The mod reads its id, type, status and
// teammateId; the rest fills the type as its docs define it. Its task status tells waiting as running, and idle, a turn
// ended, as completed, which a subagent's task is whatever still holds it.
const subagent = (status: AgentStatus, id = "a1"): AgentInfo => ({
  id,
  description: "d",
  type: "Explore",
  status,
  kind: "local_agent",
  taskStatus: status === "waiting" ? "running" : status === "idle" ? "completed" : status,
  label: "d",
  startTime: START,
  cwd: "/work",
  tokenCount: 0,
  tokenSamples: [],
  hasRow: false,
});

// Numbers from the screenshot this mod replaces: 797.1K tokens in a 1M window,
// 5h resetting in 2h56m, 7d resetting in 1d1h, $635.27, Opus 5.5.
// Anthropic's pricing table as the page serves it, USD per million tokens.
const md = [
  "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |",
  "| :-- | :-- | :-- | :-- | :-- | :-- |",
  "| Claude Fable 5.1 | $10 / MTok | $12.50 / MTok | $20 / MTok | $0.25 / MTok<sup>1</sup> | $50 / MTok |",
  "| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |",
  "| Claude Opus 5 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok |",
  "| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok |",
  "| Claude Sonnet 5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.20 / MTok | $10 / MTok |",
  "| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |",
  "| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |",
].join("\n");

// The time a test's clock starts at, so every run sees the same time; the time zone stays the machine's. On a whole UTC
// hour, every zone's local clock reads a whole or quarter hour, never the last minute before one, where a reset named by
// the hour would round across it.
const START = Date.parse("2026-10-27T12:00:00Z");
// The clock a test's `on` answers the mod's time from. The kit takes one registration per test, so the first call makes it, at
// `now`, and every later call returns that same clock. A first call without `now` throws: no clock starts at the real time.
const clocks = new WeakMap<On, MockClock>();
function clockOn(on: On, now?: number): MockClock {
  let clock = clocks.get(on);
  if (!clock) {
    if (now === undefined) throw new Error("clockOn: the test's first call names the time its clock starts at");
    clock = mock.clock(on, { now });
    clocks.set(on, clock);
  }
  return clock;
}
// A git file as the mod's fs.stat reads it, written at `mtimeMs`.
const gitFile = (mtimeMs: number, size = 41): FsStat => ({ kind: "file", size, mtimeMs, isLink: false });
// The mod's fs.stat answers from `stats`, by path, for the test to change; a path not in it is missing.
function statsOn(on: On, stats: Record<string, FsStat>): void {
  on("fs.stat", (_$, e, next) => {
    const hit = stats[e.path];
    return hit ? { value: hit } : next(e);
  });
}
// What the state answers for a key it already holds.
const held = <T>(value: T) => () => ({ value: { value, version: 1 } });
// The session's state already holds the credits a usage lookup left, as a turn's lookup would have.
const lookupSays = (on: On, credits: StatusCredits) => on("state.get", { plugin: "cockpit", key: "credits" }, held(credits));
// Settling the clock finishes the mod's unawaited work, but its $.state writes draw only at the redraw rate: draw `ui` now.
async function caughtUp(on: On, ui: { redraw: () => Promise<void> }): Promise<void> {
  await clockOn(on).settle();
  await ui.redraw();
}
// The agents $.agent.list() answers in a test, read at each call, so a test can change them as it runs.
const agentLists = new WeakMap<On, () => AgentInfo[]>();
const agentsOn = (on: On, agents: () => AgentInfo[]) => void agentLists.set(on, agents);
// The status row draws under the prompt, below the engine's hint line, which a test stands in for: before its first
// call of $, as the kit requires. It registers the test's clock, so a test's own start for it goes here.
// The band above the prompt draws nothing of its own until the mod's git row has something to show.
function stubHint(on: On, now?: number): void {
  clockOn(on, now);
  // The rows ask which subagents work: none, unless the test lists them with agentsOn.
  on("agent.list", () => ({ value: agentLists.get(on)?.() ?? [] }));
  on("ui.render", { component: "PromptHint" }, ($, e) => $.ui.resolve(e).Text({ children: "? for shortcuts" }));
  on("ui.render", { component: "AbovePrompt" }, ($, e) => $.ui.resolve(e).Text({ children: "" }));
}
// A window wider than any explanation's or the warning's full tier, so a test that reads one reads it whole: the line
// shows a shorter tier only where a test names a narrower width.
const WIDE_COLUMNS = 400;
// The columns the engine keeps free each side of the lines under the prompt, as the hook takes them off the viewport.
const HINT_INSET = 4;
// `columns` is the width the lines under the prompt have, as the specs give it: the viewport is that much wider.
function mountHint($: Engine, isDraft = false, columns = WIDE_COLUMNS): Promise<Mounted<"terminal", "PromptHint">> {
  return mountHintIn($, columns + HINT_INSET, isDraft);
}
function mountHintIn($: Engine, viewportColumns: number, isDraft = false): Promise<Mounted<"terminal", "PromptHint">> {
  return $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "PromptHint", props: { isDraft, isWorking: false, hint: "? for shortcuts" }, viewport: { columns: viewportColumns, rows: 40 } });
}
// A session started with these limits. By default the 5h is at 70% with 2 hours to its reset, 3 hours into its 5: at that
// pace it runs out in 1h17m, 42m before it resets.
async function startWithLimits($: Engine, on: On, rateLimits?: SessionRateLimit[]): Promise<void> {
  const now = clockOn(on).now();
  on("session.start", ($, e) => ({ cwd: e.cwd }));
  on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: rateLimits ?? [{ kind: "five_hour", percentUsed: 70, resetsAt: new Date(now + 120 * 60_000).toISOString() }] } }));
  on("session.model", () => ({ value: "claude-opus-5-5" }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
}

// A session idle with its cache 3 minutes from cold: the commands the mod runs over 2 polls (none, before the
// person's first prompt is asserted), then a prompt typed at the composer, then 3 polls more.
async function handoffRuns($: Engine, on: On, { model = "claude-opus-5-5", rateLimits = [], ttl = "1h", agents = [], after = 3, trace = [], toasts = [], settings = {}, ago = 57, reloaded = false, credits }: { model?: string; rateLimits?: SessionRateLimit[]; ttl?: string; agents?: AgentInfo[]; after?: number; trace?: string[]; toasts?: string[]; settings?: Record<string, unknown>; ago?: number; reloaded?: boolean; credits?: StatusCredits } = {}): Promise<string[]> {
  stubHint(on, START);
  if (credits) lookupSays(on, credits);
  // An hour-TTL write 57 minutes ago: 3 minutes left, inside the 5-minute lead. A five-minute write 3 minutes ago has 2 left;
  // "5m-late", 4.5 minutes ago, has 30 seconds, inside the 1-minute lead of a five-minute cache.
  const clock = clockOn(on);
  const ran: string[] = [];
  // "5m-held": written for five minutes, yet read back whole after ten idle ones, 57 minutes ago: it outlived its label.
  const written = { ephemeral_5m_input_tokens: ttl === "5m" || ttl === "5m-late" ? 1_000_000 : 0, ephemeral_1h_input_tokens: ttl === "1h" ? 1_000_000 : 0 };
  const usage = { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation: written };
  const row = (id: string, minutesAgo: number, u: object) =>
    JSON.stringify({ type: "assistant", requestId: id, timestamp: new Date(START - minutesAgo * 60_000).toISOString(), message: { model: "claude-opus-5-5", usage: u } });
  const transcript =
    ttl === "5m-held"
      ? [
          row("r0", 67, { ...usage, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 0 } }),
          row("r1", 57, { ...usage, cache_read_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 0 } }),
        ].join("\n")
      : row("r1", ttl === "1h" ? ago : ttl === "5m-late" ? 4.5 : 3, usage);
  // The handoff trace as the mod last wrote it.
  let traced: string[] = [];
  on("state.set", { plugin: "cockpit", key: "handoffTrace" }, ($, e, next) => {
    traced = Array.isArray(e.value) ? e.value.map(String) : [];
    return next(e);
  });
  on("session.start", ($, e) => ({ cwd: e.cwd }));
  on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits } }));
  on("session.model", () => ({ value: model }));
  on("session.id", () => ({ value: "sid-1" }));
  on("settings.read", () => ({ value: settings }));
  agentsOn(on, () => agents);
  on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
  on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
  on("process.spawn", async function* () {
    yield { stream: "stdout", text: transcript };
    return { value: { code: 0, signal: null } };
  });
  // A command run with an argument reads as the person would type it, the argument after the name.
  on("command.run", (_$, e) => {
    ran.push(e.args ? `${e.command} ${e.args}` : e.command);
    return { text: "" };
  });
  // A prompt the mod submits itself is a ping.
  on("prompt.submit", (_$, e) => {
    if (e.origin.kind === "plugin") ran.push("ping");
    return { text: e.text };
  });
  on("ui.toast", (_$, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });

  // A module loaded again after the person's prompt finds its times in the session's state.
  if (reloaded) on("state.get", { plugin: "cockpit", key: "stretch" }, () => ({ value: { value: { promptAt: START - 60_000, handoffAt: 0, compactedAt: 0 }, version: 1 } }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const ui = await mountHint($);
  await caughtUp(on, ui);
  const polls = async (n: number) => {
    for (let i = 0; i < n; i++) await clock.advance(2_000);
  };

  // No prompt of the person's since the mod loaded: nothing runs.
  if (!reloaded) {
    await polls(2);
    expect(ran).toEqual([]);
    // A prompt typed at the composer: the next poll runs the handoff, and the ones after it do not run it again.
    await typeAtComposer($, "hi");
  }
  await polls(after);
  trace.push(...traced);
  await ui.unmount();
  return ran;
}

describe("cockpit", () => {
  test("draws the status row under the prompt", async ($, on) => {
    stubHint(on, START);
    const now = clockOn(on).now();
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: {
        startedAt: 0,
        // Auto-compaction at 900,000 tokens, as Claude Code's summary breakdown reports it.
        context: { tokens: 797_100, window: 1_000_000, breakdown: breakdownOf(1_000_000, 797_100, 900_000) },
        rateLimits: [
          { kind: "five_hour", percentUsed: 40, resetsAt: new Date(now + 10_560_000).toISOString() },
          { kind: "seven_day", percentUsed: 20, resetsAt: new Date(now + 90_030_000).toISOString() },
          { kind: "seven_day_fable", percentUsed: 86 },
        ],
      },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);

    // The model name is one Text per glyph, so only its first glyph is matchable here.
    expect(await ui.find({ type: "Text", text: "O" })).toBeDefined();
    // Hovered, each limit's reset by its clock time.
    expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 20%: it resets at ${CLOCK}\\.$`));
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 40%: it resets at ${CLOCK}\\.$`));
    // A window the mod has no bar for shows as its name and percentage.
    expect(await ui.find({ type: "Text", text: "seven_day_fable 86%" })).toBeDefined();
    // The context bar against the 900,000-token compaction threshold: 797,100 used is 88%, so 1 of 10 cells of window
    // left underneath; past the 200,000-token smart zone, none on top. 597,100 of the 700,000 between the smart zone
    // and the threshold is 85%: the full moon. The threshold comes after the first draw, which measures the whole window.
    expect(await contextBar(on, ui)).toEqual({ badge: " ● ", lit: "U_________" });
    // Hovered, the 102,900 tokens left.
    expect(await explanationOf(ui, "context")).toContain("102.9K");
    // A row wraps between segments, none of which shrinks, so a narrow terminal never squeezes a glyph out; a gap is
    // padding after a tag, so a wrapped line starts flush.
    const rows = await tagRows(ui);
    expect(rows).toHaveLength(1);
    expect(elements(rows[0]?.children ?? []).every((part) => part.props.flexShrink === 0 && part.props.paddingLeft === undefined)).toBe(true);
    await ui.unmount();
  });

  test("leaves out a hidden tag, and draws tags with no gap between them touching", { options: { layout: withStatus("model,limit_5h,context,turns,tokens,cache", "limit_7d") } }, async ($, on) => {
    stubHint(on, START);
    const now = clockOn(on).now();
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [{ kind: "seven_day", percentUsed: 20, resetsAt: new Date(now + 90_030_000).toISOString() }] },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    expect(await ui.find({ type: "Text", text: "O" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /1d1h/ })).toBeUndefined();
    const rows = await tagRows(ui);
    expect(rows).toHaveLength(1);
    expect(rowSpelled(rows[0]).map((part) => part.slice(0, 1))).toEqual(["O", "◇"]);
    await ui.unmount();
  });

  test("parts the status row's tags by the gaps it names, and a spacer first draws it against the right edge", { options: { layout: withStatus("spacer,model,gap-2,limit_7d,gap-3,limit_5h,context,turns,tokens,cache") } }, async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const rows = await tagRows(ui);
    // No limit reading yet: the limits draw nothing and fold with the gaps around them, the widest staying.
    expect(rowSpelled(rows[0]).slice(0, 3)).toEqual(["<1", "Opus 5.5", "_3"]);
    expect(rowSpelled(rows[0])).not.toContain("_2");
    await ui.unmount();
  });

  test("starts each row at the left edge by default: no spacer", async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const rows = await tagRows(ui);
    // The default order parts each tag from the next by one column.
    expect(rowSpelled(rows[0]).slice(0, 2)).toEqual(["Opus 5.5", "_1"]);
    expect(rowSpelled(rows[0]).some((part) => part.startsWith("<"))).toBe(false);
    await ui.unmount();
  });

  // The spacers share the room the tags leave: a run of two takes two shares, so it pushes twice as hard as one. A tag
  // that draws nothing (the costs and cache, before a token scan) leaves the spacers around it to meet.
  for (const [order, spelled] of [
    // model costs || limits | turns || cache context
    ["model,tokens,spacer,spacer,limit_7d,limit_5h,spacer,turns,spacer,spacer,cache,context", ["Opus 5.5", "<2", "7d", "5h", "<1", "⏎", "<2", "◇"]],
    // model limits context | turns costs cache
    ["model,limit_7d,limit_5h,context,spacer,turns,tokens,cache", ["Opus 5.5", "7d", "5h", "◇", "<1", "⏎"]],
    // model 7d | 5h, the tags left out each after the one before it in the default order: context, turns, costs, cache.
    ["model,limit_7d,spacer,limit_5h", ["Opus 5.5", "7d", "<1", "5h", "◇", "⏎"]],
  ] as const) {
    test(`draws ${order.replaceAll(",spacer", " |").replaceAll(",", " ")} with its spacers as shares of the room`, { options: { layout: withStatus(order) } }, async ($, on) => {
      stubHint(on, START);
      on("session.start", ($, e) => ({ cwd: e.cwd }));
      const resetsAt = new Date(clockOn(on).now() + 90_030_000).toISOString();
      on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [{ kind: "seven_day", percentUsed: 20, resetsAt }, { kind: "five_hour", percentUsed: 10, resetsAt }] } }));
      on("session.model", () => ({ value: "claude-opus-5-5" }));
      on("session.turns", () => ({ value: 3 }));
      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
      const ui = await mountHint($);
      // A tag spelled by its first glyphs: a limit by its badge, the context by its icon, the turns by mark and count.
      const short = (part: string) => (part.startsWith("<") || part === "Opus 5.5" ? part : /^(7d|5h)/.exec(part)?.[0] ?? (part.startsWith("◇") ? "◇" : part.split(/\s+/)[0] ?? part));
      const row = (await tagRows(ui))[0];
      expect(rowSpelled(row).map(short)).toEqual(spelled);
      await ui.unmount();
    });
  }

  test("draws each row on its side of the prompt in the layout", { options: { layout: `${STATUS};prompt;${GIT};fresh;compact;explain` } }, async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    expect(await above.find({ type: "Text", text: "O" })).toBeDefined();
    await above.unmount();
    const below = await mountHint($);
    expect(await below.find({ type: "Text", text: "O" })).toBeUndefined();
    await below.unmount();
  });

  // Any tag goes in any row: the folder, a git part, beside the model under the prompt.
  test("draws a git part and a status tag in one row", { options: { layout: "prompt;model,gap-1,folders;fresh;compact;explain;hidden;branch,worktree,pr,review,comments,sync,conflict,checks,changes,limit_7d,limit_5h,context,turns,tokens,cache" } }, async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/work" }));
    on("session.cwd", () => ({ value: "/work" }));
    on("process.run", () => ({ value: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository", isStdoutTruncated: false, isStderrTruncated: false } }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect(rowSpelled((await tagRows(ui))[0])).toEqual(["Opus 5.5", "_1", "work"]);
    await ui.unmount();
  });

  test("draws the smart zone left on top of the context bar, sized by the smart_zone_tokens option", { options: { smart_zone_tokens: 100_000 } }, async ($, on) => {
    stubHint(on, START);
    // 50,000 of a 1,000,000 window with no compaction threshold reported: 5% used, 9 cells of window left underneath;
    // half of the 100,000-token smart zone left, 5 cells on top; past half of it, the filled diamond.
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 50_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const context = must(await ui.find({ type: "Box", key: "context" }), "the context chip");
    expect(flat(context.children[0])).toBe(" ◆ ");
    expect(litCells(context.children.slice(1))).toBe("BBBBBUUUU_");
    expect(await explanationOf(ui, "context")).toContain("950.0K");
    await ui.unmount();
  });

  test("draws the context bar as full-height blocks of the window left with the smart_zone option off", { options: { smart_zone: false } }, async ($, on) => {
    stubHint(on, START);
    // 300,000 of a 1,000,000 window: 30% used, 7 cells left, each both halves; the moon a quarter full (◔), not a diamond.
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 300_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const context = must(await ui.find({ type: "Box", key: "context" }), "the context chip");
    expect(flat(context.children[0])).toBe(" ◔ ");
    const cells = elements(context.children.slice(1));
    expect(cells.map((t) => (t.props.backgroundColor !== "#373a48" ? "B" : "_")).join("")).toBe("BBBBBBB___");
    expect(cells.every((t) => t.props.color === t.props.backgroundColor)).toBe(true);
    await ui.unmount();
  });

  // The context bar's limit is the one the session reports, whatever the model's window or the person's settings make it:
  // the compaction threshold when auto-compaction is on, else the raw window, else the window the usage names. Each case
  // names the window, the tokens and the breakdown, and the bar is the arithmetic on them: the tokens left, the share of
  // them underneath (B both halves lit, T the smart zone's top half, U the bottom half), and the glyph for the zone.
  // The bar as drawn once the mod caught up: the breakdown comes after the first draw.
  const contextBar = async (on: On, ui: Mounted<"terminal", "PromptHint">) => {
    await caughtUp(on, ui);
    const chip = must(await ui.find({ type: "Box", key: "context" }), "the context chip");
    return { badge: flat(chip.children[0]), lit: litCells(chip.children.slice(1)) };
  };
  const smartZone = { smart_zone_tokens: 150_000 };
  for (const [title, options, context, left, bar] of [
    // 675,000 of the 1,350,000 before compaction is 50%: 5 cells left. Against the 1,500,000 window it would be 825.0K left.
    // Past the smart zone, so nothing on top; (675,000 - 150,000) of the 1,200,000 beyond it is the moon's third quarter step.
    ["measures a 1.5M window against the compaction threshold the breakdown reports", smartZone, { tokens: 675_000, window: 1_500_000, breakdown: breakdownOf(1_500_000, 675_000, 1_350_000) }, "675.0K", { badge: " ◑ ", lit: "UUUUU_____" }],
    // A 200,000 window with auto-compaction off: the raw window is the limit, 100,000 left, half of it used. 50,000 of the
    // 150,000-token smart zone is left, 3 cells on top; past half of it, the filled diamond.
    ["measures a 200k window against the window itself when auto-compaction is off", smartZone, { tokens: 100_000, window: 200_000, breakdown: breakdownOf(200_000, 100_000) }, "100.0K", { badge: " ◆ ", lit: "BBBUU_____" }],
    // No breakdown: the window the usage names is the limit. 750,000 of 1,500,000 is 50%; the default 200,000-token smart zone is spent.
    ["measures a window with no breakdown against the whole window", {}, { tokens: 750_000, window: 1_500_000 }, "750.0K", { badge: " ◑ ", lit: "UUUUU_____" }],
  ] satisfies [string, Record<string, number>, SessionContextUsage, string, { badge: string; lit: string }][])
    test(title, { options }, async ($, on) => {
      stubHint(on, START);
      on("session.start", ($, e) => ({ cwd: e.cwd }));
      on("session.usage", () => ({ value: { startedAt: 0, context, rateLimits: [] } }));
      on("session.model", () => ({ value: "claude-opus-5-5" }));
      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
      const ui = await mountHint($);
      expect(await contextBar(on, ui)).toEqual(bar);
      expect(await explanationOf(ui, "context")).toContain(left);
      await ui.unmount();
    });

  test("reads the compaction threshold again when a turn ends", { options: smartZone }, async ($, on) => {
    stubHint(on, START);
    // The threshold the session reports changes between turns, as a setting or a different model's window would change it.
    let threshold = 1_350_000;
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 675_000, window: 1_500_000, breakdown: breakdownOf(1_500_000, 675_000, threshold) }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    expect(await contextBar(on, ui)).toEqual({ badge: " ◑ ", lit: "UUUUU_____" });
    expect(await explanationOf(ui, "context")).toContain("675.0K");
    // Against 900,000: 225,000 left, 75% used, 2 cells left; (675,000 - 150,000) of the 750,000 beyond the smart zone is the fourth moon.
    threshold = 900_000;
    await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000 });
    expect(await contextBar(on, ui)).toEqual({ badge: " ◕ ", lit: "UU________" });
    expect(await explanationOf(ui, "context")).toContain("225.0K");
    await ui.unmount();
  });

  test("draws each limit's time left on top, its usage left underneath, and the empty track to 100%", async ($, on) => {
    stubHint(on, START);
    const now = clockOn(on).now();
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: {
        startedAt: 0,
        context: { window: 1_000_000 },
        // 7d: 36% of the time left, 85% of usage left. 5h: 55% of the time left, 28% of usage left.
        rateLimits: [
          { kind: "seven_day", percentUsed: 15, resetsAt: new Date(now + 217_728_000).toISOString() },
          { kind: "five_hour", percentUsed: 72, resetsAt: new Date(now + 9_900_000).toISOString() },
        ],
      },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);

    // B both halves lit, T top (time) only, U bottom (usage) only, _ neither; 7 cells for 7d, then 10 for 5h.
    // A dim half is #373a48: the glyph colour is the top half, the background the bottom.
    const cells = litCells(await ui.findAll({ type: "Text", text: "▀" }));
    expect(cells).toBe("BBUUU__BBTTT_____");
    // Hovered, each limit's reset by its clock time.
    expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 15%: it resets at ${CLOCK}\\.$`));
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 72%: it resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // A limit_style the mod does not know draws the two lanes cockpit 1.1.0 drew: the reading above, in the same colours.
  test("draws both limit tags as classic for a limit_style it does not know", { options: { limit_style: "fancy" } }, async ($, on) => {
    stubHint(on, START);
    const now = clockOn(on).now();
    await startWithLimits($, on, [
      { kind: "seven_day", percentUsed: 15, resetsAt: new Date(now + 217_728_000).toISOString() },
      { kind: "five_hour", percentUsed: 72, resetsAt: new Date(now + 9_900_000).toISOString() },
    ]);
    const ui = await mountHint($);
    const cells = elements(await ui.findAll({ type: "Text", text: "▀" }));
    expect(litCells(cells)).toBe("BBUUU__BBTTT_____");
    // The 7d's lanes from #c084fc to #643296, its fifth cell four sevenths of the way, as lerp truncates.
    expect(cells[0]?.props).toMatchObject({ color: "#c084fc", backgroundColor: "#c084fc" });
    expect(cells[4]?.props).toMatchObject({ color: "#373a48", backgroundColor: "#844eb9" });
    expect(flat(elements(must(await ui.find({ type: "Box", key: "seven_day" }), "the 7d tag").children)[0])).toBe(" 7d ");
    await ui.unmount();
  });

  // A 7d reading with `passed` of its window gone at START, and the 5h's alike.
  const reading = (kind: "seven_day" | "five_hour", percentUsed: number, passed: number): SessionRateLimit => {
    const windowMs = kind === "seven_day" ? 604_800_000 : 18_000_000;
    return { kind, percentUsed, resetsAt: new Date(START + (1 - passed) * windowMs).toISOString() };
  };
  // A reset built from local parts, as the person's clock reads it: `days` from START's local day at hour:minute:second.
  const localAt = (days: number, hour: number, minute = 0, second = 0): Date => {
    const start = new Date(START);
    return new Date(start.getFullYear(), start.getMonth(), start.getDate() + days, hour, minute, second);
  };
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  // Any reset clock, for a reset a test cannot pin to the minute: `3 PM`, `Thu 3:30 PM`, `next Thu 9 AM`.
  const CLOCK = "(?:(?:next )?(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) )?(?:1[0-2]|[1-9])(?::[0-5]\\d)? [AP]M";
  // A 7d reading at `percentUsed` that resets at `resetsAt`.
  const sevenResettingAt = (percentUsed: number, resetsAt: Date): SessionRateLimit => ({ kind: "seven_day", percentUsed, resetsAt: resetsAt.toISOString() });
  // A limit tag as drawn: its badge's text, its bar glyph by glyph (on a gauge █ a full cell, ▐ or ▌ the half on the
  // pipe's side, a space an empty cell, │ the pipe), and each glyph's colour and background.
  const limitTagOf = async (ui: { find: Mounted["find"] }, key: string) => {
    const [badge, ...bar] = elements(must(await ui.find({ type: "Box", key }), `the ${key} tag`).children);
    return { badge: flat(badge), bar: bar.map(flat).join(""), colors: bar.map(({ props }) => props.color), backgrounds: bar.map(({ props }) => props.backgroundColor) };
  };

  test("reads the limit and its percent used, rounded, in the gauge's badge", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 50.6, 1 / 3)]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "seven_day")).badge).toBe(" 7d 51% ");
    await ui.unmount();
  });

  test("draws half the length, rounded down, on each side of the gauge's pipe: 5 at the 5h's 10, 3 at the 7d's 7", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    // Too early in either window for a pace, its window not begun, so each side is blank.
    await startWithLimits($, on, [reading("seven_day", 1, -0.5), reading("five_hour", 1, -0.5)]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    expect((await limitTagOf(ui, "seven_day")).bar).toBe("   │   ");
    await ui.unmount();
  });

  // On a 10-cell 7d gauge each side is 10 halves. 51% with a third gone is r 1.53, over pace: it runs out with 35% of the
  // window to go, 3 halves right of the pipe, from amber towards red. 10% with 60% gone is r 0.17, under pace: 83% of
  // the target unused, 8 halves left of the pipe, in slate.
  for (const [title, used, passed, bar, colors] of [
    ["fills the gauge's right side outward from the pipe over pace, amber turning red", 51, 1 / 3, "     │█▌   ", [[5, "#e5e7eb"], [6, "#fbbf24"], [7, "#f8a12c"]]],
    ["fills the gauge's left side outward from the pipe under pace, in slate", 10, 0.6, " ████│     ", [[1, "#94a3b8"], [4, "#94a3b8"], [5, "#e5e7eb"]]],
  ] as const)
    test(title, { options: { limit_style: "gauge", limit_7d_length: 10 } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [reading("seven_day", used, passed)]);
      const ui = await mountHint($);
      const gauge = await limitTagOf(ui, "seven_day");
      expect(gauge.bar).toBe(bar);
      // The pipe, at 5, in the par colour.
      expect(colors.map(([i]) => [i, gauge.colors[i]])).toEqual(colors);
      await ui.unmount();
    });

  // 51% with a third of the 7d gone is over pace with a usable reading; each of these takes the pace away: no reset time, a
  // reset not ahead of now, and a window not begun, its reset a window and a half ahead, so the share passed is -0.5.
  for (const [title, limit] of [
    ["draws a gauge with no reset time without a pace", { kind: "seven_day", percentUsed: 51 }],
    ["draws a gauge without a pace when its reset is not ahead of now", { kind: "seven_day", percentUsed: 51, resetsAt: new Date(START - 3_600_000).toISOString() }],
    ["draws a gauge without a pace before its window has begun", reading("seven_day", 51, -0.5)],
  ] satisfies [string, SessionRateLimit][])
    test(title, { options: { limit_style: "gauge", limit_7d_length: 10 } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [limit]);
      const ui = await mountHint($);
      const gauge = await limitTagOf(ui, "seven_day");
      expect(gauge.badge).toBe(" 7d 51% ");
      expect(gauge.bar).toBe("     │     ");
      // Every cell grey, the pipe dim: no pace colour anywhere.
      expect(gauge.backgrounds).toEqual(Array(11).fill("#373a48"));
      expect(gauge.colors).toEqual([...Array(5).fill("#373a48"), "#6b7280", ...Array(5).fill("#373a48")]);
      await ui.unmount();
    });

  // The pace needs no response of this session in the last 10 minutes, nor a tenth of the window gone: 51% with 5% of the
  // window gone is over pace.
  test("draws the gauge's pace while less than a tenth of the window has passed", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 51, 0.05)]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "seven_day")).bar).not.toBe("     │     ");
    expect(await explanationOf(ui, "limit_7d")).toMatch(/^7d at 51%: at this pace it runs out in /);
    await ui.unmount();
  });

  // The 7d's own gradient over 7 cells, #c084fc to #643296 as lerp truncates it, and the grey of an empty half.
  const LIT_7D = ["#c084fc", "#b277ec", "#a269db", "#925bc9"];
  const GREY = "#373a48";
  // The 5h's own gradient over 10 cells, #22d3ee to #0f8c96 as lerp truncates it, and the lanes' pace colours.
  const LIT_5H = ["#22d3ee", "#20cce5", "#1ec4db", "#1cbcd1", "#1ab4c8", "#18acbe", "#16a5b4", "#149dab"];
  const RED = "#ef4444";
  const SPARE = "#60a5fa";
  const SEVERE = "#991b1b";
  // On a 7-cell 7d tag, 51% with a third gone is par 33%, 1.2 cells ahead: the token lane on top lit to the usage left,
  // 49%, 3 cells, its last 2 impacted, amber to red; the time lane below lit to the par left, 67%, 4 cells. 38% is 0.3
  // cells ahead, which impacts the token lane's last of 4 cells. 33% is a hair behind par, which spares no cell. 10%
  // with 60% gone is 3.5 cells behind par: 3 of the token lane's 6 cells are spare, and the time lane is lit to 2. 80%
  // with 45% gone is 2.45 cells ahead, which impacts 3 cells, more than the token lane's 1: its time lane's 3 cells draw
  // deep red. 95% with 80% gone is 1.05 cells ahead, 2 impacted, while the token lane rounds down to none.
  for (const [title, used, passed, tops, bottoms] of [
    ["lights the lanes' last token cells amber to red, one per cell the usage is ahead of par", 51, 1 / 3, ["#c084fc", "#fbbf24", RED, GREY, GREY, GREY, GREY], [...LIT_7D, GREY, GREY, GREY]],
    ["lights the lanes' last token cell amber for any spend ahead of par", 38, 1 / 3, [...LIT_7D.slice(0, 3), "#fbbf24", GREY, GREY, GREY], [...LIT_7D, GREY, GREY, GREY]],
    ["draws the lanes on par in the limit's gradient with no pace colour", 33, 1 / 3, [...LIT_7D, GREY, GREY, GREY], [...LIT_7D, GREY, GREY, GREY]],
    ["draws the lanes' last token cells in the spending-welcome colour, one per cell the usage is behind par", 10, 0.6, [...LIT_7D.slice(0, 3), SPARE, SPARE, SPARE, GREY], [...LIT_7D.slice(0, 2), GREY, GREY, GREY, GREY, GREY]],
    ["draws the lanes' time lane deep red when more cells are impacted than the token lane holds", 80, 0.45, ["#fbbf24", ...Array(6).fill(GREY)], [SEVERE, SEVERE, SEVERE, GREY, GREY, GREY, GREY]],
    ["draws the lanes' time lane deep red when the token lane is empty and the usage ahead of par", 95, 0.8, Array(7).fill(GREY), [SEVERE, ...Array(6).fill(GREY)]],
  ] as const)
    test(title, { options: { limit_style: "lanes" } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [reading("seven_day", used, passed)]);
      const ui = await mountHint($);
      const lanes = await limitTagOf(ui, "seven_day");
      expect(lanes.badge).toBe(" 7d ");
      expect(lanes.bar).toBe("▀▀▀▀▀▀▀");
      // The glyph colour is the token lane, the background the time lane.
      expect(lanes.colors).toEqual([...tops]);
      expect(lanes.backgrounds).toEqual([...bottoms]);
      await ui.unmount();
    });

  // On a 10-cell 5h tag with its target at 100%, 38% used with 19% gone is 1.9 cells ahead of par: 2 cells impacted at
  // the end of the token lane, lit to the usage left, 62%, 6 cells. The time lane is lit to the par left, 81%, 8 cells.
  test("lights the 5h lanes' tokens on top and the par left below, the impacted token cells amber to red", { options: { limit_style: "lanes" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("five_hour", 38, 0.19)]);
    const ui = await mountHint($);
    const lanes = await limitTagOf(ui, "five_hour");
    expect(lanes.bar).toBe("▀".repeat(10));
    // The glyph colour is the token lane, the background the time lane.
    expect(lanes.colors).toEqual([...LIT_5H.slice(0, 4), "#fbbf24", RED, GREY, GREY, GREY, GREY]);
    expect(lanes.backgrounds).toEqual([...LIT_5H, GREY, GREY]);
    await ui.unmount();
  });

  // A notch tag's one lane is each cell's background; ▏ in the par colour is the notch, on the left edge of the cell
  // after the par left. On 7 cells, 51% with a third gone leaves par 67%, 4.7 cells, so the notch sits after the 5th:
  // the usage left, 3.4 cells, lit to 3, and the 2 empty cells before the notch amber beside it turning red. 10% with
  // 60% gone leaves par 40%, 2.8 cells, so the notch sits after the 3rd, the 3 lit past it slate. On a 1-cell lane the
  // par left of 60% rounds to the whole lane, so the notch sits after it.
  for (const [title, length, used, passed, bar, backgrounds] of [
    ["notches the lane at the par left and draws the empty cells before it amber to red over pace", 7, 51, 1 / 3, "     ▏ ", [...LIT_7D.slice(0, 3), "#faac29", "#fbbf24", GREY, GREY]],
    ["notches the lane at the par left and draws the lit cells past it in slate under pace", 7, 10, 0.6, "   ▏   ", [...LIT_7D.slice(0, 3), "#94a3b8", "#94a3b8", "#94a3b8", GREY]],
    ["notches the lane after its last cell when the par left fills it", 1, 10, 0.4, " ▏", ["#c084fc", GREY]],
  ] as const)
    test(title, { options: { limit_style: "notch", limit_7d_length: length } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [reading("seven_day", used, passed)]);
      const ui = await mountHint($);
      const notch = await limitTagOf(ui, "seven_day");
      expect(notch.badge).toBe(" 7d ");
      expect(notch.bar).toBe(bar);
      expect(notch.backgrounds).toEqual([...backgrounds]);
      expect(notch.colors[bar.indexOf("▏")]).toBe("#e5e7eb");
      await ui.unmount();
    });

  // 51% of the 7d with a third gone is over pace with a usable reading; each of these takes the pace away. The usage
  // left, 49%, lights 3 of 7 cells either way, the lanes' token lane on top; their time lane below is the time left: none
  // without a reset time or with its reset passed, all 7 with the window not begun, its reset a window and a half ahead.
  const DIM = "#6b7280";
  for (const [why, limit, top] of [
    ["with no reset time", { kind: "seven_day", percentUsed: 51 }, 0],
    ["with its reset not ahead of now", { kind: "seven_day", percentUsed: 51, resetsAt: new Date(START - 3_600_000).toISOString() }, 0],
    ["before its window has begun", reading("seven_day", 51, -0.5), 7],
  ] satisfies [string, SessionRateLimit, number][]) {
    test(`draws both lanes dim without a pace ${why}`, { options: { limit_style: "lanes" } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [limit]);
      const ui = await mountHint($);
      const lanes = await limitTagOf(ui, "seven_day");
      expect(lanes.colors).toEqual([DIM, DIM, DIM, GREY, GREY, GREY, GREY]);
      expect(lanes.backgrounds).toEqual([...Array(top).fill(DIM), ...Array(7 - top).fill(GREY)]);
      await ui.unmount();
    });
    test(`draws the notch style's usage dim with no notch without a pace ${why}`, { options: { limit_style: "notch" } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [limit]);
      const ui = await mountHint($);
      const notch = await limitTagOf(ui, "seven_day");
      expect(notch.bar).toBe("       ");
      expect(notch.backgrounds).toEqual([DIM, DIM, DIM, GREY, GREY, GREY, GREY]);
      await ui.unmount();
    });
  }

  // 30% of the 7d with no reset time has no pace and no time left: the usage left, 70%, lights the token lane dim to 4
  // of 7 cells, and the time lane is empty.
  test("draws the lanes' token lane dim and the time lane empty at 30% with no reset time", { options: { limit_style: "lanes" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 30 }]);
    const ui = await mountHint($);
    const lanes = await limitTagOf(ui, "seven_day");
    expect(lanes.colors).toEqual([DIM, DIM, DIM, DIM, GREY, GREY, GREY]);
    expect(lanes.backgrounds).toEqual(Array(7).fill(GREY));
    await ui.unmount();
  });

  // The 7d, 5h and context bars, each with a value to show while hovered.
  const mountBars = async ($: Engine, on: On) => {
    stubHint(on, START);
    const resetsAt = new Date(START + 9_900_000).toISOString();
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [{ kind: "seven_day", percentUsed: 20, resetsAt }, { kind: "five_hour", percentUsed: 10, resetsAt }] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    return mountHint($);
  };
  // The cells each bar draws, as the ▀ glyphs in its tag, by the limit_7d_length, limit_5h_length and context_length options.
  for (const [title, options, lengths] of [
    ["draws the 7d, 5h and context bars 7, 10 and 10 cells long with no length set, as cockpit 1.1.0 did", {}, { "7d": 7, "5h": 10, context: 10 }],
    ["draws a 14-cell 7d bar at limit_7d_length 14", { limit_7d_length: 14 }, { "7d": 14, "5h": 10, context: 10 }],
    ["draws a 1-cell context bar at context_length 0, the shortest a bar gets", { context_length: 0 }, { "7d": 7, "5h": 10, context: 1 }],
    ["draws a 12-cell 5h bar at limit_5h_length 12.7, a fraction rounded down", { limit_5h_length: 12.7 }, { "7d": 7, "5h": 12, context: 10 }],
  ] satisfies [string, Record<string, number>, { "7d": number; "5h": number; context: number }][])
    test(title, { options }, async ($, on) => {
      const ui = await mountBars($, on);
      const length = async (key: string) => elements(must(await ui.find({ type: "Box", key }), `the ${key} tag`).children).filter((cell) => flat(cell) === "▀").length;
      expect({ "7d": await length("seven_day"), "5h": await length("five_hour"), context: await length("context") }).toEqual(lengths);
      await ui.unmount();
    });
  // A hovered value no longer lays over its tag, so a bar shorter than the value has nothing to spill over the tag before it.
  for (const [title, options, key] of [
    ["lays no countdown over a 1-cell 5h bar", { limit_5h_length: 1 }, "five_hour"],
    ["lays no tokens left over the context bar at context_length 0", { context_length: 0 }, "context"],
  ] satisfies [string, Record<string, number>, string][])
    test(title, { options }, async ($, on) => {
      const ui = await mountBars($, on);
      expect(elements(must(await ui.find({ type: "Box", key }), `the ${key} tag`).children).filter((part) => part.props.position === "absolute")).toEqual([]);
      await ui.unmount();
    });

  // The marks of the turns, subagents' turns, costs and subagents' costs chips, in the order the row draws them.
  const TURNS_SPLIT = [["turns", " ⏎ ", "7 / 1", "7 / 1"], ["agent_turns", " \uf0e7 ", "1 / 2", "\uf0e7 1 / 2"]] as const;
  const SPLIT = [...TURNS_SPLIT, ["tokens", " Σ ", "$3.24", "1.31M"], ["agents", " \uf0e7 ", "$0.01", "151.0K"]] as const;
  for (const [title, options, chips, marks] of [
    ["counts the main session's and its subagents' tokens once per request, priced from the live table", {}, SPLIT, ["⏎", "\uf0e7", "Σ", "\uf0e7"]],
    ["adds the subagents' cost and tokens to the main session's one chip when merge_costs is on", { merge_costs: true }, [...TURNS_SPLIT, ["tokens", " Σ ", "$3.25", "1.46M"]], ["⏎", "\uf0e7", "Σ"]],
    // agent_turns, left out of the layout, goes after turns.
    ["draws the subagents' costs as a tag of their own, where the layout puts it", { layout: `prompt;agents,spacer,turns,gap-1,tokens;fresh;compact;explain;hidden;${GIT.replaceAll(",gap-1", "")},model,limit_7d,limit_5h,context,cache` }, SPLIT, ["\uf0e7", "⏎", "\uf0e7", "Σ"]],
  ] as const) {
    test(title, { options }, async ($, on) => {
      stubHint(on, START);
      const usage = (inp: number, out: number, read: number, w5: number) => ({
        input_tokens: inp,
        output_tokens: out,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: w5,
        cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: 0 },
      });
      // Request A is two content blocks, so two lines; the agent's prompt is over Haiku 5.5's 100,000-token tier.
      const a = { type: "assistant", requestId: "A", message: { model: "claude-opus-5-5", usage: usage(10_000, 100_000, 1_000_000, 200_000) } };
      const agent = { type: "assistant", requestId: "B", agentId: "a1", message: { model: "claude-haiku-5-5", usage: usage(0, 1_000, 150_000, 0) } };
      // Claude Code's own <synthetic> message carries a usage of nothing: not a request, not unpriced.
      const synthetic = { type: "assistant", requestId: "S", message: { model: "<synthetic>", usage: usage(0, 0, 0, 0) } };
      // The agent's second request: one output token, so the totals below stay as they were.
      const agent2 = { type: "assistant", requestId: "C", agentId: "a1", message: { model: "claude-haiku-5-5", usage: usage(0, 1, 0, 0) } };
      const transcript = [a, a, { type: "user", message: { content: "usage" } }, synthetic, agent, agent2].map((r) => JSON.stringify(r)).join("\n");
      let argv: readonly string[] = [];

      on("session.start", ($, e) => ({ cwd: e.cwd }));
      on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
      on("session.model", () => ({ value: "claude-opus-5-5" }));
      on("session.id", () => ({ value: "sid-1" }));
      on("session.turns", () => ({ value: 7 }));
      on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
      on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
      on("process.spawn", async function* (_$, e) {
        argv = e.argv;
        // Split mid-line, as a pipe hands text over.
        yield { stream: "stdout", text: transcript.slice(0, 50) };
        yield { stream: "stdout", text: transcript.slice(50) };
        return { value: { code: 0, signal: null } };
      });

      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
      const ui = await mountHint($);

      await caughtUp(on, ui);
      expect(argv).toEqual(["find", "/home/u/.claude/projects", "-path", "*sid-1*", "-name", "*.jsonl", "-exec", "grep", "-h", "-e", '"usage"', "-e", '"compact_boundary"', "{}", "+"]);
      // Each chip: a space, its tag, and its value's tag right against it.
      // A: 1,310,000 tokens at Opus 5.5's rates is $3.24. The agent: 151,000 tokens at the over-100k tier is $0.01.
      // The prompts / the main session's requests: A once though written twice; the subagents' turns: one subagent / its
      // two requests.
      for (const [key, tag, value, hover] of chips) {
        const chip = must(await ui.find({ type: "Box", key }), `the ${key} chip`);
        expect(flat(chip.children[0])).toBe(tag);
        // Padded to the value alone, a space each side.
        expect(flat(chip.children[1])).toBe(` ${value} `);
        // Hovered, the explanation line shows what the tag's own hover showed.
        expect(await explanationOf(ui, key)).toContain(hover);
      }
      // Merged, the agents' chip is gone.
      expect(await ui.findAll({ type: "Box", key: "agents" })).toHaveLength(chips.some(([key]) => key === "agents") ? 1 : 0);
      const drawn = rowSpelled((await tagRows(ui))[0]).map((part) => part.trim().charAt(0));
      expect(drawn.filter((mark) => ["⏎", "Σ", "\uf0e7"].includes(mark))).toEqual(marks);
      await ui.unmount();
    });
  }

  test("times the main conversation's cache from its last request: warm with what a read costs, cold with a rewrite", async ($, on) => {
    stubHint(on, START);
    // An hour-TTL write, then a read: the cache lives an hour from the read. 1,000,000 cached tokens on Opus 5.5:
    // $0.20 read, $8.00 written for an hour. A subagent's later request with a 5m write changes nothing here.
    const row = (minutesAgo: number, usage: object, extra: object = {}) =>
      JSON.stringify({ type: "assistant", requestId: `r${minutesAgo}`, timestamp: new Date(START - minutesAgo * 60_000).toISOString(), message: { model: "claude-opus-5-5", usage }, ...extra });
    let minutes = 10;
    const transcript = () =>
      [
        row(minutes + 5, { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } }),
        row(minutes, { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }),
        row(1, { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 9, ephemeral_1h_input_tokens: 0 } }, { agentId: "a1" }),
      ].join("\n");
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      yield { stream: "stdout", text: transcript() };
      return { value: { code: 0, signal: null } };
    });

    // The chip once this session's token scan is drawn.
    const chip = async (ui: Mounted<"terminal", "PromptHint">) => {
      await caughtUp(on, ui);
      return must(await ui.find({ type: "Box", key: "cache" }), "the cache chip");
    };
    const mount = () =>
      mountHint($);

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    let ui = await mount();
    let cache = await chip(ui);
    // 50 minutes left of the hour.
    expect(flat(cache.children[0])).toBe(" ● ");
    expect(flat(cache.children[1])).toBe(" 50m $0.20 ");
    // Hovered, the explanation line shows what writing it again costs once cold.
    expect(await explanationOf(ui, "cache")).toContain("$8.00");
    // Hoverable, so the value stands on the grey.
    expect(JSON.stringify(cache.children[1])).toContain("#373a48");
    await ui.unmount();

    // 20 minutes left: a third of the hour, so the moon is half gone.
    minutes = 40;
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    ui = await mount();
    expect(flat((await chip(ui)).children[0])).toBe(" ◑ ");
    await ui.unmount();

    // A request that has just ended has the whole hour left, which reads 59m from the first frame, never 1h0m.
    minutes = 0;
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    ui = await mount();
    expect(flat((await chip(ui)).children[1])).toBe(" 59m $0.20 ");
    await ui.unmount();

    // Two hours on, the hour is up: the next prompt writes the cache again.
    minutes = 120;
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    ui = await mount();
    cache = await chip(ui);
    expect(flat(cache.children[0])).toBe(" ○ ");
    expect(flat(cache.children[1])).toBe(" cold $8.00 ");
    // Cold, it still has an explanation, so the value stands on the grey too.
    expect(JSON.stringify(cache.children[1])).toContain("#373a48");
    await ui.unmount();
  });

  test("shows a limit another session was refused on as used up, until it resets", async ($, on) => {
    stubHint(on, START);
    // This session last heard 40% of the 5h window used; another session's transcript has its refusal, resetting in an hour.
    const now = clockOn(on).now();
    const refusal = JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      apiError: "usage_limit_reached",
      quotaLimits: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor((now + 3_600_000) / 1000) },
    });
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [{ kind: "five_hour", percentUsed: 40, resetsAt: new Date(now + 10_800_000).toISOString() }] },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("process.run", (_$, e) => ({
      value: { exitCode: e.argv[0] === "sh" ? 0 : 1, stdout: e.argv[0] === "sh" ? `${refusal}\n` : "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
    }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    // Usage left is the bars' bottom halves: none once refused, where 40% used would light 6.
    const lit = (await ui.findAll({ type: "Text", text: "▀" })).filter((t) => t.props.backgroundColor !== "#373a48").length;
    expect(lit).toBe(0);
    await ui.unmount();
  });

  test("draws the explanation line under the prompt by default, after the fresh-start and compaction lines", async ($, on) => {
    stubHint(on, START);
    const below = await mountHint($);
    const drawn = await below.drawn();
    expect(leaves(isDrawn(drawn) ? drawn.children : []).at(-1)?.props.key).toBe("explain");
    await below.unmount();
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    expect(await above.find({ type: "Box", key: "explain" })).toBeUndefined();
    await above.unmount();
    // The default layout as the order pane lists it: a stale default naming forecast would add an empty row-3.
    const pane = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    expect((await pane.find({ type: "Client", key: "lines" }))?.props.props).toMatchObject({ items: ["row-1", "prompt", "row-2", "fresh", "compact", "explain", "hidden", "spacer", "row"] });
    await pane.unmount();
  });

  // forecast is no longer a line's name: a saved layout's line of it is an empty row, and the explanation line goes last.
  test("draws the explanation line last under the prompt for a saved layout that names forecast", { options: { layout: `forecast;${GIT};prompt;${STATUS};fresh;compact` } }, async ($, on) => {
    stubHint(on, START);
    on("session.root", () => ({ value: "/work" }));
    on("session.cwd", () => ({ value: "/work" }));
    // Outside a repository the git row holds the folder alone.
    on("process.run", () => ({ value: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository", isStdoutTruncated: false, isStderrTruncated: false } }));
    await startWithLimits($, on);
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    // A line spelled: a row as "row", anything else as its text.
    const lines = async () => {
      const drawn = modRow(await above.drawn());
      return leaves(drawn?.children ?? []).map((line) => (line.props.flexWrap === "wrap" ? "row" : flat(line)));
    };
    await caughtUp(on, above);
    // The line that named forecast is an empty row, which draws nothing: above the prompt only the git row draws.
    expect(await lines()).toEqual(["row"]);
    await above.unmount();
    const below = await mountHint($);
    const drawn = await below.drawn();
    const last = leaves(isDrawn(drawn) ? drawn.children : []).at(-1);
    expect(last?.props.key).toBe("explain");
    expect(flat(last)).toMatch(/at this pace/);
    await below.unmount();
  });

  for (const [title, options, line] of [
    ["draws the explanation line blank with nothing to show", {}, ""],
    ["draws no explanation line and no run-out warning anywhere with explain_row off", { explain_row: false }, undefined],
  ] as const)
  test(title, { options }, async ($, on) => {
    stubHint(on, START);
    // With explain_row on nothing is shown: no limit at all. Off, a 5h that runs out early has no place to warn.
    await startWithLimits($, on, line === undefined ? undefined : []);
    const below = await mountHint($);
    const explain = await below.find({ type: "Box", key: "explain" });
    expect(explain?.text).toBe(line);
    expect(await below.find({ type: "Text", text: /at this pace/ })).toBeUndefined();
    await below.unmount();
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    expect(await above.find({ type: "Text", text: /at this pace/ })).toBeUndefined();
    await above.unmount();
  });

  // The kit lays nothing out, so the row is read off the props: the mark, then one Text that the engine cuts at the edge
  // with `…`, in Boxes none of which wraps.
  test("draws the run-out warning on one row, the mark then one Text cut with … at the line's edge, nothing wrapping", async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on);
    const ui = await mountHint($);
    const explain = must(await ui.find({ type: "Box", key: "explain" }), "the explanation line");
    expect(explain.props.height).toBe(1);
    // Outermost first: the hint's own column goes, then the explanation line, leaving what the warning sits in.
    const [, ...holding] = (await ui.findAll({ type: "Box", text: /at this pace/ })).filter((b) => b.props.key !== "explain");
    expect(holding.length).toBeGreaterThan(0);
    expect(holding.map((b) => b.props.flexWrap)).not.toContain("wrap");
    const words = must(await ui.find({ type: "Text", text: /at this pace/ }), "the warning's words");
    expect(words.props.wrap).toBe("truncate-end");
    expect(words.text).toMatch(/^ 5h at 70%: /);
    await ui.unmount();
  });

  test("draws the explanation line above the prompt when the layout puts it there", { options: { layout: `explain;${GIT};prompt;${STATUS};fresh;compact` } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on);
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    expect(await above.find({ type: "Text", text: /at this pace/ })).toBeDefined();
    await above.unmount();
    const below = await mountHint($);
    expect(await below.find({ type: "Text", text: /at this pace/ })).toBeUndefined();
    await below.unmount();
  });

  // The 5h window is 300 minutes long. 70% used with 2h left is 3h in: at that pace 100% comes 1h17m from now, 42m before the reset.
  // The 5h at 2% with its window begun a second ago has its run-out 49 seconds from now, a run-out under a minute reads any moment.
  // None of these depends on when this session last responded: the warning reads the clock alone.
  for (const [title, used, resetsInSec, options, shown] of [
    ["warns when a limit runs out before it resets at the pace so far", 70, 7_200, {}, new RegExp(`^\\uf071 5h at 70%: at this pace it runs out in 1h17m, 42m before it resets at ${CLOCK}\\.$`)],
    ["stays quiet while the pace reaches the reset with room to spare", 40, 7_200, {}, undefined],
    ["warns early in a window, where the pace is noise, with its run-out under a minute from now", 2, 17_999, {}, new RegExp(`^\\uf071 5h at 2%: at this pace it runs out any moment, 4h59m before it resets at ${CLOCK}\\.$`)],
    ["stays quiet when the person turned limit_forecast off", 70, 7_200, { limit_forecast: false }, undefined],
  ] as const)
  test(title, { options }, async ($, on) => {
    stubHint(on, START);
    const now = clockOn(on).now();
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: {
        startedAt: 0,
        context: { window: 1_000_000 },
        rateLimits: [
          { kind: "five_hour", percentUsed: used, resetsAt: new Date(now + resetsInSec * 1_000).toISOString() },
          // 7d is 85% gone at 20% used: on track, so it never gets a line of its own.
          { kind: "seven_day", percentUsed: 20, resetsAt: new Date(now + 90_030_000).toISOString() },
        ],
      },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const explain = must(await ui.find({ type: "Box", key: "explain" }), "the explanation line");
    // The warning sign, then the sentence; blank when the warning does not apply.
    expect(shownIn(explain)).toMatch(shown ?? /^$/);
    await ui.unmount();
  });

  // Both limits run out before their resets; the line warns of the one that runs out first. The 7d at 99% with a day
  // left is 6 days in: 1h27m to go. The 5h at 70% with 2h left runs out in 1h17m, at 65% in 1h36m.
  for (const [five, shown, hidden] of [
    [70, /^\uf071 5h at 70%: at this pace it runs out in 1h17m, /, /7d at/],
    [65, /^\uf071 7d at 99%: at this pace it runs out in 1h27m, /, /5h at/],
  ] as const)
  test(`warns of the limit that runs out sooner, with the 5h at ${five}% and the 7d at 99%`, async ($, on) => {
    stubHint(on, START);
    const now = clockOn(on).now();
    await startWithLimits($, on, [
      { kind: "five_hour", percentUsed: five, resetsAt: new Date(now + 120 * 60_000).toISOString() },
      { kind: "seven_day", percentUsed: 99, resetsAt: new Date(now + 86_400_000).toISOString() },
    ]);
    const ui = await mountHint($);
    const explain = must(await ui.find({ type: "Box", key: "explain" }), "the explanation line");
    expect(shownIn(explain)).toMatch(shown);
    expect(shownIn(explain)).not.toMatch(hidden);
    await ui.unmount();
  });

  // The spec's narrow line: the 5h at 70% with 2 hours to its reset at 3 PM. After the mark and its space, 50 columns leave
  // 48: its shorter tier is 59 characters, its short one 33, which shows down to 35 columns. At 34 it no longer fits the 32
  // left, and the values-only tier shows.
  test("warns in the tier that fits the columns left after the mark and its space", async ($, on) => {
    stubHint(on, localAt(0, 13).getTime());
    await startWithLimits($, on);
    const warned: string[] = [];
    for (const columns of [50, 35, 34]) {
      const ui = await mountHint($, false, columns);
      warned.push(shownIn(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line")));
      await ui.unmount();
    }
    expect(warned).toEqual([" 5h 70%: out in 1h17m, resets 3 PM", " 5h 70%: out in 1h17m, resets 3 PM", " 5h 70% · out in 1h17m · 3 PM"]);
  });

  // A session that draws all ten explained tags, under the prompt by default: the 5h at 70% with 2 hours to its reset,
  // so the run-out warning shows, the 7d at 20%, 120,000 of 200,000 tokens of context left, 7 prompts, and the main
  // session's one request writing 1,000,000 tokens to an hour's cache `cachedAgo` minutes ago. With `agents`, a
  // subagent still running whose one request read 150,000 tokens and wrote 1,000. Opus 5.5 writes the cache for $8.00,
  // reads it for $0.20.
  async function explained($: Engine, on: On, { cachedAgo = 10, agents = true, columns = undefined as number | undefined } = {}): Promise<Mounted<"terminal", "PromptHint">> {
    stubHint(on, START);
    const now = clockOn(on).now();
    const at = new Date(now - cachedAgo * 60_000).toISOString();
    const usage = (out: number, read: number, w1: number) => ({ input_tokens: 0, output_tokens: out, cache_read_input_tokens: read, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: w1 } });
    const main = { type: "assistant", requestId: "A", timestamp: at, message: { model: "claude-opus-5-5", usage: usage(10, 0, 1_000_000) } };
    const agent = { type: "assistant", requestId: "B", agentId: "a1", timestamp: at, message: { model: "claude-haiku-5-5", usage: usage(1_000, 150_000, 0) } };
    const transcript = [main, ...(agents ? [agent] : [])].map((r) => JSON.stringify(r)).join("\n");
    if (agents) agentsOn(on, () => [subagent("running", "a1")]);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: {
        startedAt: 0,
        context: { tokens: 80_000, window: 200_000 },
        rateLimits: [
          { kind: "five_hour", percentUsed: 70, resetsAt: new Date(now + 120 * 60_000).toISOString() },
          { kind: "seven_day", percentUsed: 20, resetsAt: new Date(now + 90_030_000).toISOString() },
        ],
      },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("session.turns", () => ({ value: 7 }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      yield { stream: "stdout", text: transcript };
      return { value: { code: 0, signal: null } };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($, false, columns);
    await caughtUp(on, ui);
    return ui;
  }

  for (const [style, said] of [["classic", ""], ["gauge", ", the gauge's too"]] as const)
    test(`joins each of the ten tags, agent_turns and agent_cache_hits too, to a hover scope of its own, which reveals its explanation in the explanation line${said}`, { options: { limit_style: style } }, async ($, on) => {
      const ui = await explained($, on);
      for (const [tag, key] of EXPLAINED) expect(await drawnTag(ui, key)).toMatchObject({ hover: { scope: `explain-${tag}` } });
      // Each explanation hidden until its tag's scope is hovered, then laid over the line from its top left corner.
      expect(await explanationsIn(ui)).toMatchObject(EXPLAINED.map(([tag]) => ({ props: { position: "absolute", top: 0, left: 0, width: "100%", display: "none" }, hover: { scope: `explain-${tag}`, display: "flex" } })));
      await ui.unmount();
    });

  // The kit lays nothing out, so the height is read off the props: a line of one row, and nothing in its flow that a
  // hover reveals, so neither a hover nor the pointer moving between tags can give it a second row. The warning stays
  // in its flow; each explanation lies over it.
  test("keeps the explanation line one row before, during and after a hover, with nothing in its flow that a hover reveals", async ($, on) => {
    const ui = await explained($, on);
    const line = must(await ui.find({ type: "Box", key: "explain" }), "the explanation line");
    expect(line.props).toMatchObject({ flexDirection: "row", width: "100%", height: 1 });
    expect(line.props.minHeight).toBeUndefined();
    const [warning] = leaves(line.children);
    expect([warning?.props.height, warning?.props.position]).toEqual([undefined, undefined]);
    expect(flat(warning)).toMatch(/at this pace/);
    expect(await revealedInFlow(ui)).toEqual([]);
    await ui.unmount();
  });

  // The tier is picked from the width at each draw, so a wider or a narrower window changes what the line shows, never
  // its rows.
  for (const [merged, options] of [["cache hits", { merge_cache_hits: true }], ["turns", { merge_turns: true }]] as const)
  test(`keeps the explanation line one row, each explanation one Text, at 130 and at 40 columns, the ${merged} merged`, { options }, async ($, on) => {
    for (const columns of [130, 40]) {
      const ui = columns === 130 ? await explained($, on, { columns }) : await mountHint($, false, columns);
      await expectOneRow(ui);
      await ui.unmount();
    }
  });

  // Nothing is measured: a session with no subagent and a cold cache, whose explanations are shorter, and one with both
  // draw the same one row.
  for (const [what, fixture] of [["no subagent and a cold cache", { agents: false, cachedAgo: 120 }], ["a running subagent and a warm cache", { agents: true, cachedAgo: 10 }]] as const)
    test(`keeps the explanation line one row at 40 columns with ${what}`, async ($, on) => {
      const ui = await explained($, on, { ...fixture, columns: 40 });
      await expectOneRow(ui);
      await ui.unmount();
    });

  // The subagents' cache hits explanation's full tier is wider than 78 columns: there a shorter tier shows, on the one row.
  test("keeps the explanation line one row at 78 columns, a shorter tier of the subagents' cache hits explanation in it", async ($, on) => {
    const wide = await explained($, on);
    const full = await explanationOf(wide, "agent_cache_hits");
    await wide.unmount();
    expect([...full].length).toBeGreaterThan(78);
    const ui = await mountHint($, false, 78);
    await caughtUp(on, ui);
    expect([...(await explanationOf(ui, "agent_cache_hits"))].length).toBeLessThanOrEqual(78);
    await expectOneRow(ui);
    await ui.unmount();
  });

  // 741,200 of 967,000 usable tokens left: the full tier is 38 characters, so it fits the line at 80 columns, and at
  // 200 and 60, as the window widens and narrows, on the same one row.
  test("shows the full tier when it fits the line, at 80 columns and as the window goes from 200 to 60", async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 225_800, window: 967_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    for (const columns of [80, 200, 60]) {
      const ui = await mountHint($, false, columns);
      await caughtUp(on, ui);
      expect(await explanationOf(ui, "context")).toBe("Context: 741.2K tokens left of 967.0K.");
      await expectOneRow(ui);
      await ui.unmount();
    }
  });

  // With no tier as narrow as the line, the shortest shows whole in the Text, and the engine cuts it at the edge with
  // `…`, where it would otherwise wrap onto a second row. The kit paints nothing, so the cut is read off the props.
  test("shows the shortest tier in one Text that the engine cuts with … when no tier fits the 12 columns", async ($, on) => {
    const ui = await explained($, on, { columns: 12 });
    const [text, ...more] = elements(must((await explanationsIn(ui)).find((e) => scopeOf(e) === "explain-context"), "the context explanation").children);
    expect(more).toEqual([]);
    expect(flat(text)).toBe("120.0K/200.0K left");
    expect(text?.props.wrap).toBe("truncate-end");
    await ui.unmount();
  });

  test("keeps the explanation line above the prompt one row",{ options: { layout: `explain;${GIT};prompt;${STATUS};fresh;compact` } }, async ($, on) => {
    const below = await explained($, on, { columns: 40 });
    await below.unmount();
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 42, ...SITE } });
    await expectOneRow(above);
    await above.unmount();
  });

  for (const lookup of [false, true])
    test(`keeps the explanation line one row at 1000 columns with usage_lookup ${lookup}`, { options: { usage_lookup: lookup } }, async ($, on) => {
      const ui = await explained($, on, { columns: 1000 });
      await expectOneRow(ui);
      await ui.unmount();
    });

  test("draws no overlay of its own in any of the ten tags, agent_turns and agent_cache_hits too", async ($, on) => {
    const ui = await explained($, on);
    for (const [, key] of EXPLAINED) expect(JSON.stringify(await drawnTag(ui, key))).not.toContain('"position":"absolute"');
    await ui.unmount();
  });

  // A Box placed absolute paints over those before it, so each explanation comes after the warning, on a background of its own.
  test("lays each explanation on the grey after the run-out warning, so a revealed one covers the warning's text", async ($, on) => {
    const ui = await explained($, on);
    const [warning, ...rest] = elements(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line").children);
    expect(flat(warning)).toMatch(/at this pace/);
    // As tall as the line, so a revealed explanation covers its one row, the warning included.
    expect(rest).toMatchObject(EXPLAINED.map(() => ({ props: { position: "absolute", backgroundColor: "#373a48", minHeight: "100%" } })));
    await ui.unmount();
  });

  // The kit lays nothing out, so the cut is read off the props: placed absolute over the line, an explanation is one Text
  // that the engine cuts at the edge with `…` rather than wrapping it onto a second row.
  test("cuts a long explanation at the line's edge with … in its one Text, never wrapping it", async ($, on) => {
    const ui = await explained($, on);
    const explanations = await explanationsIn(ui);
    expect(explanations).toHaveLength(EXPLAINED.length);
    for (const explanation of explanations) {
      expect(explanation.props).toMatchObject({ position: "absolute", width: "100%" });
      expect([explanation.props.height, explanation.props.overflow]).toEqual([undefined, undefined]);
      expect(elements(explanation.children).map((text) => text.props.wrap)).toEqual(["truncate-end"]);
    }
    await ui.unmount();
  });

  test("explains the context tag with the tokens left", async ($, on) => {
    const ui = await explained($, on);
    expect(await explanationOf(ui, "context")).toContain("120.0K");
    await ui.unmount();
  });

  // 7 prompts and the main session's 1 request; merged, once a subagent has run, the subagent's 1 request added to them,
  // and its count and its 1 request, as the hover had them.
  for (const [title, options, agents, shown] of [
    ["explains the turns tag before any subagent has run with what it shows", {}, false, "7 / 1"],
    [
      "explains the turns tag with the requests of the main session and its subagents together, and the subagents' count and requests, once one has run while merge_turns is on",
      { merge_turns: true },
      true,
      "Prompts sent / the requests of the main session and its subagents for them: 7 / 2. Subagents run / their requests: \uf0e7 1 / 1.",
    ],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await explained($, on, { agents });
      expect(await explanationOf(ui, "turns")).toContain(shown);
      await ui.unmount();
    });

  // The main session's 1,000,010 tokens; the subagent's 151,000; merged, both together.
  for (const [title, options, tag, shown] of [
    ["explains the costs tag with the main session's tokens", {}, "tokens", "1.00M"],
    ["explains the costs tag with the main session's and its subagents' tokens together when merge_costs is on", { merge_costs: true }, "tokens", "1.15M"],
    ["explains the subagents' costs tag with their tokens", {}, "agents", "151.0K"],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await explained($, on);
      expect(await explanationOf(ui, tag)).toContain(shown);
      await ui.unmount();
    });

  // Written 10 minutes ago the hour's cache is warm, and the explanation adds what the hover showed: the $8.00 it costs
  // once cold. Written two hours ago it is cold, and the explanation says what the tag shows.
  for (const [title, cachedAgo, shown] of [
    ["explains the warm cache tag with what the prompt costs once the cache is cold", 10, /\$0\.20.*\$8\.00/],
    ["explains the cold cache tag with what it shows", 120, /cold.*\$8\.00/],
  ] as const)
    test(title, async ($, on) => {
      const ui = await explained($, on, { cachedAgo });
      expect(await explanationOf(ui, "cache")).toMatch(shown);
      await ui.unmount();
    });

  const HOUR = 3_600_000;
  // A session whose state holds the intervals a window read 100% (and when the mod first saw it), with the given requests in its
  // transcript: `ago` is hours before START, `agent` marks a subagent's. Opus 5.5 charges $20 per million output tokens, so
  // 559,000 output tokens cost $11.18 and 998,500 cost $19.97; an unknown model has no price.
  type Request = { id: string; ago?: number; out: number; agent?: boolean; model?: string };
  // The pair the split tests share: $11.18 three hours ago, $19.97 an hour ago, a window having run out two hours ago.
  const PAIR: [Request, Request] = [{ id: "A", ago: 3, out: 559_000 }, { id: "B", ago: 1, out: 998_500 }];
  const SINCE_2H = [{ from: START - 2 * HOUR }];
  const SPLIT_TEXT = "Main session: 1.55M tokens. $31.15 at API prices: $11.18 while the plan covered it, $19.97 after a window ran out.";
  // The first lookup of the session reported €10.11 spent, the latest €28.51.
  const LOOKUP_STATE = { credits: { at: START, enabled: true, spent: 2851, cap: 5000, decimals: 2, currency: "EUR", capReached: false, reason: null }, creditsBase: { spent: 1011 } };
  const CHARGED = " Usage credits charged on the account since this session's first successful lookup: €18.40.";
  type SplitSetup = { seenAt?: number; lookup?: { credits: StatusCredits; creditsBase?: { spent: number } }; kept?: unknown; context?: { tokens?: number; window: number } };
  // The session splitWorld mounts, started, for a test that mounts it at widths of its own.
  const splitStarted = async ($: Engine, on: On, requests: Request[], intervals: { from: number; to?: number }[], { seenAt = START - 10 * HOUR, lookup, kept, context = { window: 200_000 } }: SplitSetup = {}) => {
    stubHint(on, START);
    if (kept) on("state.get", { plugin: "cockpit", key: "tokens" }, held(kept));
    if (lookup) {
      lookupSays(on, lookup.credits);
      if (lookup.creditsBase) on("state.get", { plugin: "cockpit", key: "creditsBase" }, held(lookup.creditsBase));
    }
    on("state.get", { plugin: "cockpit", key: "usedUp" }, held(intervals));
    on("state.get", { plugin: "cockpit", key: "seenAt" }, held(seenAt));
    const rows = requests.map(({ id, ago, out, agent, model = "claude-opus-5-5" }) =>
      JSON.stringify({ type: "assistant", requestId: id, ...(ago === undefined ? {} : { timestamp: new Date(START - ago * HOUR).toISOString() }), ...(agent ? { agentId: "a1" } : {}), message: { model, usage: { input_tokens: 0, output_tokens: out, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } } } }),
    );
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      // The kit refuses an empty chunk: a session whose tokens are all kept prints nothing.
      if (rows.length > 0) yield { stream: "stdout", text: rows.join("\n") };
      return { value: { code: 0, signal: null } };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  };
  const splitWorld = async ($: Engine, on: On, requests: Request[], intervals: { from: number; to?: number }[], setup: SplitSetup = {}) => {
    await splitStarted($, on, requests, intervals, setup);
    const ui = await mountHint($);
    await caughtUp(on, ui);
    return ui;
  };

  test("splits the tokens explanation into the dollars made while the plan covered them and after a window ran out", async ($, on) => {
    // The 7d read 100% two hours ago and still does: 559,000 output tokens three hours ago, 998,500 an hour ago.
    const ui = await splitWorld($, on, PAIR, SINCE_2H);
    expect(await explanationOf(ui, "tokens")).toBe(SPLIT_TEXT);
    await ui.unmount();
  });

  // 200 output tokens cost $0.004: two of them make $0.008, which the tag shows as $0.01. The after part rounds to $0.00 and the
  // plan part is what the total has left, so the three figures add up as shown.
  test("shows the plan part as the shown total less the shown after part, so the three figures add up", async ($, on) => {
    const ui = await splitWorld($, on, [{ id: "A", ago: 3, out: 200 }, { id: "B", ago: 1, out: 200 }], [{ from: START - 2 * HOUR }]);
    expect(await explanationOf(ui, "tokens")).toBe("Main session: 400 tokens. $0.01 at API prices: $0.01 while the plan covered it, $0.00 after a window ran out.");
    await ui.unmount();
  });

  // The pricing table has no row for the unknown model: its request is unpriced, and every figure carries the ~ the tag's total does.
  test("marks all three figures with ~ when a request is unpriced", async ($, on) => {
    const ui = await splitWorld($, on, [...PAIR, { id: "C", ago: 1, out: 5, model: "claude-unknown-9" }], SINCE_2H);
    expect(await explanationOf(ui, "tokens")).toBe("Main session: 1.55M tokens. ~$31.15 at API prices: ~$11.18 while the plan covered it, ~$19.97 after a window ran out.");
    await ui.unmount();
  });

  // The main session's 559,000 output tokens were made before the window ran out; the subagent's 998,500 after.
  for (const [title, options, tag, text] of [
    ["the subagents' explanation", {}, "agents", "Subagents: 998.5K tokens. $19.97 at API prices: $0.00 while the plan covered it, $19.97 after a window ran out."],
    ["the merged explanation", { merge_costs: true }, "tokens", "Main session and subagents: 1.55M tokens. $31.15 at API prices: $11.18 while the plan covered it, $19.97 after a window ran out."],
  ] as const)
    test(`counts a subagent's request made inside an interval in the after part of ${title}`, { options }, async ($, on) => {
      const ui = await splitWorld($, on, [PAIR[0], { ...PAIR[1], agent: true }], SINCE_2H);
      expect(await explanationOf(ui, tag)).toBe(text);
      await ui.unmount();
    });

  // The interval opened four hours ago, the mod first saw the session two hours ago: the request three hours ago lies inside the
  // interval yet came before the mod saw the session, so it counts as plan use.
  test("counts a request earlier than when the mod first saw the session as plan use", async ($, on) => {
    const ui = await splitWorld($, on, PAIR, [{ from: START - 4 * HOUR }], { seenAt: START - 2 * HOUR });
    expect(await explanationOf(ui, "tokens")).toBe(SPLIT_TEXT);
    await ui.unmount();
  });

  test("counts a request with no timestamp as plan use", async ($, on) => {
    const ui = await splitWorld($, on, [{ id: "A", out: 559_000 }, PAIR[1]], SINCE_2H);
    expect(await explanationOf(ui, "tokens")).toBe(SPLIT_TEXT);
    await ui.unmount();
  });

  // Two intervals, the first closed: a request in either is after, one between them is plan use. 4.5 and 1 hours ago are inside.
  test("counts only the requests inside an interval, closed or open, as made after a window ran out", async ($, on) => {
    const ui = await splitWorld($, on, [{ id: "A", ago: 4.5, out: 559_000 }, { id: "B", ago: 3, out: 998_500 }, { id: "C", ago: 1, out: 100_000 }], [{ from: START - 5 * HOUR, to: START - 4 * HOUR }, { from: START - 2 * HOUR }]);
    expect(await explanationOf(ui, "tokens")).toBe("Main session: 1.65M tokens. $33.15 at API prices: $19.97 while the plan covered it, $13.18 after a window ran out.");
    await ui.unmount();
  });

  // The tokens a copy of the module before this change kept in the state have no after part; the scan rewrites them a moment later.
  test("reads the tokens kept without an after part as all plan use", async ($, on) => {
    const kept = { main: { tokens: 1_000, usd: 12.5, requests: 2, unpriced: 0 }, agents: { tokens: 0, usd: 0, requests: 0, unpriced: 0, count: 0 } };
    const ui = await splitWorld($, on, [{ id: "A", ago: 3, out: 200 }], [{ from: START - 2 * HOUR }], { kept });
    expect(await explanationOf(ui, "tokens")).toBe("Main session: 1.0K tokens. $12.50 at API prices: $12.50 while the plan covered it, $0.00 after a window ran out.");
    await ui.unmount();
  });

  // The credits sentence belongs to the split: with no interval the explanation has none, whatever the lookup holds.
  test("has no credits sentence, with the lookup on and its credits and base kept, when no interval is recorded", { options: { usage_lookup: true } }, async ($, on) => {
    const ui = await splitWorld($, on, PAIR, [], { lookup: LOOKUP_STATE });
    expect(await explanationOf(ui, "tokens")).toBe("Main session: $31.15 for 1.55M tokens.");
    await ui.unmount();
  });

  // No successful lookup has been made in the session, so there is no base to measure the credits charged from.
  test("has no credits sentence, with the lookup on and an interval recorded, when the session has no first lookup base", { options: { usage_lookup: true } }, async ($, on) => {
    const ui = await splitWorld($, on, PAIR, SINCE_2H, { lookup: { credits: LOOKUP_STATE.credits } });
    expect(await explanationOf(ui, "tokens")).toBe(SPLIT_TEXT);
    await ui.unmount();
  });

  test("explains the tokens tag as before, with no split, when no interval is recorded", async ($, on) => {
    const ui = await splitWorld($, on, PAIR, []);
    expect(await explanationOf(ui, "tokens")).toBe("Main session: $31.15 for 1.55M tokens.");
    await ui.unmount();
  });

  test("ends the split explanation's full tier in a sentence with the usage credits charged since the session's first successful lookup, on its one line", { options: { usage_lookup: true } }, async ($, on) => {
    const ui = await splitWorld($, on, PAIR, SINCE_2H, { lookup: LOOKUP_STATE });
    expect(await explanationOf(ui, "tokens")).toBe(SPLIT_TEXT + CHARGED);
    await expectOneRow(ui);
    await ui.unmount();
  });

  for (const [title, options, tag] of [
    ["subagents'", {}, "agents"],
    ["merged", { merge_costs: true }, "tokens"],
  ] as const)
    test(`ends the ${title} split explanation in the credits sentence as well`, { options: { usage_lookup: true, ...options } }, async ($, on) => {
      const ui = await splitWorld($, on, [{ ...PAIR[1], agent: true }], SINCE_2H, { lookup: LOOKUP_STATE });
      expect((await explanationOf(ui, tag)).endsWith(CHARGED)).toBe(true);
      await expectOneRow(ui);
      await ui.unmount();
    });

  // The lookup's credits and base still sit in the state from an earlier session with the option on.
  test("has no credits sentence, and says nothing of usage credits, with usage_lookup off", { options: { usage_lookup: false } }, async ($, on) => {
    const ui = await splitWorld($, on, PAIR, SINCE_2H, { lookup: LOOKUP_STATE });
    expect(await explanationOf(ui, "tokens")).toBe(SPLIT_TEXT);
    expect(await explanationOf(ui, "tokens")).not.toMatch(/usage credits/i);
    await ui.unmount();
  });

  const noAgents = { tokens: 0, usd: 0, requests: 0, unpriced: 0, after: 0, count: 0 };
  // Before any interval is recorded: the main session's requests kept at $31.15 for 12.34M tokens; then the main
  // session's 559,000 output tokens and a subagent's 998,500, merged and the subagent's alone.
  for (const [title, options, tag, requests, kept, shown] of [
    ["the main session's", {}, "tokens", [], { main: { tokens: 12_340_000, usd: 31.15, requests: 2, unpriced: 0, after: 0 }, agents: noAgents }, ["Main session: $31.15 for 12.34M tokens.", "Main: $31.15 for 12.34M tokens.", "Main: $31.15, 12.34M tokens", "$31.15 · 12.34M"]],
    ["the merged", { merge_costs: true }, "tokens", [PAIR[0], { ...PAIR[1], agent: true }], undefined, ["Main session and subagents: $31.15 for 1.55M tokens.", "All: $31.15 for 1.55M tokens.", "All: $31.15, 1.55M tokens", "$31.15 · 1.55M"]],
    // Its shorter tier reads as the full one, the short who the same word.
    ["the subagents'", {}, "agents", [PAIR[0], { ...PAIR[1], agent: true }], undefined, ["Subagents: $19.97 for 998.5K tokens.", "Subagents: $19.97, 998.5K tokens", "$19.97 · 998.5K"]],
  ] as const)
    test(`explains ${title} costs before any interval is recorded in tiers down to the dollars and the tokens`, { options }, async ($, on) => {
      await splitStarted($, on, [...requests], [], { kept });
      expect(await tiersShown($, on, tag)).toEqual(shown);
    });

  // A viewport exactly as wide as the merged full tier leaves the line under the prompt four columns short of it, so the
  // line shows the shorter tier whole rather than the full one cut.
  test("explains the merged costs in their shorter tier in a viewport only as wide as the full tier", { options: { merge_costs: true } }, async ($, on) => {
    await splitStarted($, on, [PAIR[0], { ...PAIR[1], agent: true }], []);
    const full = "Main session and subagents: $31.15 for 1.55M tokens.";
    const ui = await mountHintIn($, [...full].length);
    await caughtUp(on, ui);
    expect(await explanationOf(ui, "tokens")).toBe("All: $31.15 for 1.55M tokens.");
    await expectOneRow(ui);
    await ui.unmount();
  });

  // With an interval recorded, the pair split as the tests above split it, the subagent's request made after in the
  // merged and the subagents' cases. The main session's has usage credits charged since the first lookup, which only its
  // full tier ends in.
  for (const [title, options, tag, requests, lookup, shown] of [
    [
      "the main session's",
      { usage_lookup: true },
      "tokens",
      PAIR,
      LOOKUP_STATE,
      [SPLIT_TEXT + CHARGED, "Main session: $31.15 at API prices: $11.18 while the plan covered it, $19.97 after a window ran out.", "Main: $31.15, $19.97 after a window ran out", "$31.15 · plan $11.18 · after $19.97"],
    ],
    [
      "the merged",
      { merge_costs: true },
      "tokens",
      [PAIR[0], { ...PAIR[1], agent: true }],
      undefined,
      [
        "Main session and subagents: 1.55M tokens. $31.15 at API prices: $11.18 while the plan covered it, $19.97 after a window ran out.",
        "Main session and subagents: $31.15 at API prices: $11.18 while the plan covered it, $19.97 after a window ran out.",
        "All: $31.15, $19.97 after a window ran out",
        "$31.15 · plan $11.18 · after $19.97",
      ],
    ],
    [
      "the subagents'",
      {},
      "agents",
      [PAIR[0], { ...PAIR[1], agent: true }],
      undefined,
      [
        "Subagents: 998.5K tokens. $19.97 at API prices: $0.00 while the plan covered it, $19.97 after a window ran out.",
        "Subagents: $19.97 at API prices: $0.00 while the plan covered it, $19.97 after a window ran out.",
        "Subagents: $19.97, $19.97 after a window ran out",
        "$19.97 · plan $0.00 · after $19.97",
      ],
    ],
  ] as const)
    test(`explains ${title} costs split by an interval in tiers down to the total and its plan and after parts`, { options }, async ($, on) => {
      await splitStarted($, on, [...requests], SINCE_2H, { lookup });
      expect(await tiersShown($, on, tag)).toEqual(shown);
    });

  // The unknown model's request is unpriced: beside priced ones every figure carries ~, and alone each reads $?, in every
  // tier. With subagents, the subagent makes it beside the pair, or it is the subagent's only request, or both the main
  // session and the subagent make one and nothing is priced. A request counts once by its id, so the subagent's has its own.
  const UNPRICED: Request = { id: "C", ago: 1, out: 5, model: "claude-unknown-9" };
  const PAIR_AGENT_UNPRICED = [PAIR[0], { ...PAIR[1], agent: true }, { ...UNPRICED, agent: true }];
  const AGENT_UNPRICED = [PAIR[0], { ...UNPRICED, agent: true }];
  const ALL_UNPRICED = [UNPRICED, { ...UNPRICED, id: "D", agent: true }];
  for (const [whose, options, tag, title, requests, intervals, shown] of [
    ["the main session's", {}, "tokens", "~ before any interval is recorded", [...PAIR, UNPRICED], [], ["Main session: ~$31.15 for 1.55M tokens.", "Main: ~$31.15 for 1.55M tokens.", "Main: ~$31.15, 1.55M tokens", "~$31.15 · 1.55M"]],
    [
      "the main session's",
      {},
      "tokens",
      "~ split by an interval",
      [...PAIR, UNPRICED],
      SINCE_2H,
      [
        "Main session: 1.55M tokens. ~$31.15 at API prices: ~$11.18 while the plan covered it, ~$19.97 after a window ran out.",
        "Main session: ~$31.15 at API prices: ~$11.18 while the plan covered it, ~$19.97 after a window ran out.",
        "Main: ~$31.15, ~$19.97 after a window ran out",
        "~$31.15 · plan ~$11.18 · after ~$19.97",
      ],
    ],
    ["the main session's", {}, "tokens", "$? before any interval is recorded", [UNPRICED], [], ["Main session: $? for 5 tokens.", "Main: $? for 5 tokens.", "Main: $?, 5 tokens", "$? · 5"]],
    [
      "the main session's",
      {},
      "tokens",
      "$? split by an interval",
      [UNPRICED],
      SINCE_2H,
      ["Main session: 5 tokens. $? at API prices: $? while the plan covered it, $? after a window ran out.", "Main session: $? at API prices: $? while the plan covered it, $? after a window ran out.", "Main: $?, $? after a window ran out", "$? · plan $? · after $?"],
    ],
    ["the merged", { merge_costs: true }, "tokens", "~ before any interval is recorded", PAIR_AGENT_UNPRICED, [], ["Main session and subagents: ~$31.15 for 1.55M tokens.", "All: ~$31.15 for 1.55M tokens.", "All: ~$31.15, 1.55M tokens", "~$31.15 · 1.55M"]],
    [
      "the merged",
      { merge_costs: true },
      "tokens",
      "~ split by an interval",
      PAIR_AGENT_UNPRICED,
      SINCE_2H,
      [
        "Main session and subagents: 1.55M tokens. ~$31.15 at API prices: ~$11.18 while the plan covered it, ~$19.97 after a window ran out.",
        "Main session and subagents: ~$31.15 at API prices: ~$11.18 while the plan covered it, ~$19.97 after a window ran out.",
        "All: ~$31.15, ~$19.97 after a window ran out",
        "~$31.15 · plan ~$11.18 · after ~$19.97",
      ],
    ],
    ["the merged", { merge_costs: true }, "tokens", "$? before any interval is recorded", ALL_UNPRICED, [], ["Main session and subagents: $? for 10 tokens.", "All: $? for 10 tokens.", "All: $?, 10 tokens", "$? · 10"]],
    [
      "the merged",
      { merge_costs: true },
      "tokens",
      "$? split by an interval",
      ALL_UNPRICED,
      SINCE_2H,
      ["Main session and subagents: 10 tokens. $? at API prices: $? while the plan covered it, $? after a window ran out.", "Main session and subagents: $? at API prices: $? while the plan covered it, $? after a window ran out.", "All: $?, $? after a window ran out", "$? · plan $? · after $?"],
    ],
    // The subagents' shorter tier reads as the full one before any interval, so the walk shows it once.
    ["the subagents'", {}, "agents", "~ before any interval is recorded", PAIR_AGENT_UNPRICED, [], ["Subagents: ~$19.97 for 998.5K tokens.", "Subagents: ~$19.97, 998.5K tokens", "~$19.97 · 998.5K"]],
    [
      "the subagents'",
      {},
      "agents",
      "~ split by an interval",
      PAIR_AGENT_UNPRICED,
      SINCE_2H,
      [
        "Subagents: 998.5K tokens. ~$19.97 at API prices: ~$0.00 while the plan covered it, ~$19.97 after a window ran out.",
        "Subagents: ~$19.97 at API prices: ~$0.00 while the plan covered it, ~$19.97 after a window ran out.",
        "Subagents: ~$19.97, ~$19.97 after a window ran out",
        "~$19.97 · plan ~$0.00 · after ~$19.97",
      ],
    ],
    ["the subagents'", {}, "agents", "$? before any interval is recorded", AGENT_UNPRICED, [], ["Subagents: $? for 5 tokens.", "Subagents: $?, 5 tokens", "$? · 5"]],
    [
      "the subagents'",
      {},
      "agents",
      "$? split by an interval",
      AGENT_UNPRICED,
      SINCE_2H,
      ["Subagents: 5 tokens. $? at API prices: $? while the plan covered it, $? after a window ran out.", "Subagents: $? at API prices: $? while the plan covered it, $? after a window ran out.", "Subagents: $?, $? after a window ran out", "$? · plan $? · after $?"],
    ],
  ] as const)
    test(`marks every tier of ${whose} costs with ${title}`, { options }, async ($, on) => {
      await splitStarted($, on, [...requests], [...intervals]);
      expect(await tiersShown($, on, tag)).toEqual(shown);
    });

  // The main session's last request left an hour's cache 18 minutes ago, 42 left: the next prompt reads it for $0.12,
  // and writing it again costs $1.40.
  const keptCache = (cachedAgo: number) => ({
    main: { tokens: 100_000, usd: 1.5, requests: 1, unpriced: 0, after: 0 },
    agents: noAgents,
    cache: { at: START - cachedAgo * 60_000, ttl: 3_600, read: 0.12, write: 1.4, prompt: 100_000, base: 100_000 },
  });
  test("explains the warm cache in tiers down to the time left, what the next prompt reads it for and what writing it again costs", async ($, on) => {
    await splitStarted($, on, [], [], { kept: keptCache(18) });
    expect(await tiersShown($, on, "cache")).toEqual([
      "Cache warm for 42m: the next prompt reads it for $0.12. Once cold, writing it again costs $1.40.",
      "Cache warm for 42m: next prompt $0.12, once cold $1.40.",
      "Warm 42m: $0.12, cold $1.40",
      "42m · $0.12 · cold $1.40",
    ]);
  });

  // Written two hours ago, the hour's cache is cold.
  test("explains the cold cache in tiers down to what writing it again costs", async ($, on) => {
    await splitStarted($, on, [], [], { kept: keptCache(120) });
    expect(await tiersShown($, on, "cache")).toEqual(["Cache cold: the next prompt writes it again for $1.40.", "Cache cold: the next prompt costs $1.40.", "Cold: next prompt $1.40", "cold $1.40"]);
  });

  // The 5h at 70% resets in 2 hours, the 7d at 20% in 1d1h. Classic says the reset alone; the gauge's 5h is over pace, 1h17m
  // from running out, and its 7d under it with ~76% unused.
  for (const [style, said, five, seven] of [
    ["classic", "", `it resets at ${CLOCK}`, `it resets at ${CLOCK}`],
    ["gauge", " on the gauge too", `at this pace it runs out in 1h1[67]m, 4[234]m before it resets at ${CLOCK}`, `at this pace it resets at ${CLOCK} with ~7[67]% unused`],
  ] as const)
    test(`explains each limit tag with its badge, its percent used and its reset by the clock${said}`, { options: { limit_style: style } }, async ($, on) => {
      const ui = await explained($, on);
      expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 70%: ${five}\\.$`));
      expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 20%: ${seven}\\.$`));
      await ui.unmount();
    });

  test("rounds a limit's percent used in its explanation, as the gauge's badge and the run-out warning round it", async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 50.6, resetsAt: new Date(clockOn(on).now() + 90_030_000).toISOString() }]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_7d")).toMatch(/ 51%/);
    await ui.unmount();
  });

  // 89% of the 7d, its reset 3 days out at 3 PM local: 63 to 87 hours away, so over half the window has passed and 89% is
  // over pace. How long it runs out in, and how long before the reset, depend on the time of day, so the sentence's shape is
  // pinned and not its numbers.
  test("explains an over-pace limit with how long from now it runs out and how long before its reset that is", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const resetsAt = localAt(3, 15);
    await startWithLimits($, on, [sevenResettingAt(89, resetsAt)]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 89%: at this pace it runs out in \\d+h\\d+m, \\d+d\\d+h before it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM\\.$`));
    await ui.unmount();
  });

  // A reset 3 days out at 3 PM local, on the 7d: 48% to 63% of its window has passed. Under pace at 10%, over it at 100%.
  const SEVEN_DAYS = 604_800_000;
  const explainedAt = async ($: Engine, on: On, limit: SessionRateLimit) => {
    stubHint(on, START);
    await startWithLimits($, on, [limit]);
    const ui = await mountHint($);
    const text = await explanationOf(ui, "limit_7d");
    await ui.unmount();
    return text;
  };

  test("explains an under-pace limit with the share of its target unused when it resets at the clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(3, 15);
    expect(await explainedAt($, on, sevenResettingAt(10, resetsAt))).toMatch(new RegExp(`^7d at 10%: at this pace it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM with ~(7[89]|8\\d)% unused\\.$`));
  });

  // A third of the window passed, its reset 5 days out at 3 PM local: used set to the share passed, so r is within 0.05 of 1.
  test("explains a limit on pace as reaching its target as it resets at the clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(5, 15);
    const share = 1 - (resetsAt.getTime() - START) / SEVEN_DAYS;
    const used = Math.round(share * 100);
    expect(await explainedAt($, on, sevenResettingAt(used, resetsAt))).toBe(`7d at ${used}%: at this pace it reaches its target as it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM.`);
  });

  // Over pace with its run-out already due or under a minute from now: a reading at 100% has run out, and one at 99.99%
  // with about half its window passed runs out under a minute from now, which reads as any moment.
  for (const [title, used] of [
    ["a reading at 100%", 100],
    ["a reading at 99.99% whose run-out falls under a minute from now", 99.99],
  ] as const)
    test(`explains ${title} as running out any moment, the time to its reset before it`, { options: { limit_style: "gauge" } }, async ($, on) => {
      const resetsAt = localAt(3, 15);
      expect(await explainedAt($, on, sevenResettingAt(used, resetsAt))).toMatch(new RegExp(`^7d at 100%: at this pace it runs out any moment, \\d+d\\d+h before it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM\\.$`));
    });

  // The spec's stale reading: the 7d at 10% with 60% of its window passed, r 0.17, so 83% of the target goes unused. The mod
  // reads no response age, so the pace stands on the clock alone, whatever the last response's age.
  test("explains a stale reading with its pace, under pace", { options: { limit_style: "gauge" } }, async ($, on) => {
    expect(await explainedAt($, on, reading("seven_day", 10, 0.6))).toMatch(new RegExp(`^7d at 10%: at this pace it resets at ${CLOCK} with ~83% unused\\.$`));
  });

  // A window not begun: its reset more than a window, 7 days, out, so the share passed is below 0 whatever the time of day.
  test("explains a reading too early in its window with its reset by the clock and no pace", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(8, 15);
    expect(await explainedAt($, on, sevenResettingAt(30, resetsAt))).toMatch(new RegExp(`^7d at 30%: it resets at ${CLOCK}\\.$`));
  });

  test("explains a classic reading with its reset by the clock whatever its pace", { options: { limit_style: "classic" } }, async ($, on) => {
    const resetsAt = localAt(3, 15);
    expect(await explainedAt($, on, sevenResettingAt(89, resetsAt))).toBe(`7d at 89%: it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM.`);
  });

  test("explains a reading without a reset time with its percent used alone", { options: { limit_style: "gauge" } }, async ($, on) => {
    expect(await explainedAt($, on, { kind: "seven_day", percentUsed: 30 })).toBe("7d at 30%.");
  });

  test("explains a reading whose reset has already passed as one without a reset time", { options: { limit_style: "gauge" } }, async ($, on) => {
    expect(await explainedAt($, on, sevenResettingAt(30, new Date(START - 3_600_000)))).toBe("7d at 30%.");
  });

  // The reset clock, on a limit with no pace so that only the clock varies. A reset later today is chosen from START's
  // local hour: the next full hour, or past midnight in the last hour of the day, which names tomorrow.
  const HOURS = ["12 AM", "1 AM", "2 AM", "3 AM", "4 AM", "5 AM", "6 AM", "7 AM", "8 AM", "9 AM", "10 AM", "11 AM", "12 PM", "1 PM", "2 PM", "3 PM", "4 PM", "5 PM", "6 PM", "7 PM", "8 PM", "9 PM", "10 PM", "11 PM"];
  const nextHour = new Date(START).getHours() + 1;
  const later: [Date, string] = nextHour < 24 ? [localAt(0, nextHour), HOURS[nextHour] ?? ""] : [localAt(1, 0), `${WEEKDAYS[localAt(1, 0).getDay()]} 12 AM`];
  const midnight = localAt(3, 0);
  for (const [title, resetsAt, clock] of [
    ["later today as the clock alone", ...later],
    ["on another day with its weekday", localAt(2, 15), `${WEEKDAYS[localAt(2, 15).getDay()]} 3 PM`],
    ["off the hour with its minutes", localAt(2, 15, 30), `${WEEKDAYS[localAt(2, 15).getDay()]} 3:30 PM`],
    ["at noon as 12 PM", localAt(2, 12), `${WEEKDAYS[localAt(2, 12).getDay()]} 12 PM`],
    ["at midnight as 12 AM", midnight, `${WEEKDAYS[midnight.getDay()]} 12 AM`],
    ["at 14:59:59 rounded up to 3 PM", localAt(2, 14, 59, 59), `${WEEKDAYS[localAt(2, 15).getDay()]} 3 PM`],
    ["at 23:59:40 rounded to the next day's 12 AM", localAt(2, 23, 59, 40), `${WEEKDAYS[localAt(3, 0).getDay()]} 12 AM`],
    ["on today's weekday a week out with next", localAt(7, 9), `next ${WEEKDAYS[localAt(7, 9).getDay()]} 9 AM`],
  ] as const)
    test(`names a reset ${title}`, { options: { limit_style: "classic" } }, async ($, on) => {
      expect(await explainedAt($, on, sevenResettingAt(30, resetsAt))).toBe(`7d at 30%: it resets at ${clock}.`);
    });

  test("names a reset at 23:59:40 today as the next day's 12 AM, not today's", { options: { limit_style: "classic" } }, async ($, on) => {
    const tomorrow = localAt(1, 0);
    const resetsAt = localAt(0, 23, 59, 40);
    expect(await explainedAt($, on, sevenResettingAt(30, resetsAt))).toBe(`7d at 30%: it resets at ${WEEKDAYS[tomorrow.getDay()]} 12 AM.`);
  });

  // The 7d at 100% pauses the 5h: its sentence names the 7d's reset, or none when the 7d has no reset time.
  const FIVE_AT_40: SessionRateLimit = { kind: "five_hour", percentUsed: 40, resetsAt: new Date(START + 3 * 3_600_000).toISOString() };
  test("explains the 5h paused until the 7d resets at its clock time", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const resetsAt = localAt(2, 15);
    await startWithLimits($, on, [sevenResettingAt(100, resetsAt), FIVE_AT_40]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 40%: it is paused until the 7d resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM.`);
    await ui.unmount();
  });

  test("explains the 5h paused without a clock when the 7d has no reset time", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 100 }, FIVE_AT_40]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toBe("5h at 40%: it is paused until the 7d resets.");
    await ui.unmount();
  });

  // A tag's tiers as the line shows them from a wide window down: the tier it shows, then at one column fewer than that
  // tier is long, the next, until none fits and the line holds the shortest whole for the engine to cut. A tier that
  // reads as the one above it shows once. Each width is a mount of its own on the session the test started.
  const tiersShown = async ($: Engine, on: On, tag: string) => {
    const shown: string[] = [];
    for (let columns = WIDE_COLUMNS; columns > 0; ) {
      const ui = await mountHint($, false, columns);
      await caughtUp(on, ui);
      const tier = await explanationOf(ui, tag);
      await ui.unmount();
      if (tier !== shown.at(-1)) shown.push(tier);
      if ([...tier].length > columns) break;
      columns = [...tier].length - 1;
    }
    return shown;
  };

  test("explains a reading without a reset time in tiers down to its badge and percent used", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 30 }]);
    expect(await tiersShown($, on, "limit_7d")).toEqual(["7d at 30%.", "7d 30%"]);
  });

  test("explains a reading with its reset alone in tiers down to its badge, percent used and clock", { options: { limit_style: "classic" } }, async ($, on) => {
    stubHint(on, START);
    const resetsAt = localAt(2, 15);
    const clock = `${WEEKDAYS[resetsAt.getDay()]} 3 PM`;
    await startWithLimits($, on, [sevenResettingAt(30, resetsAt)]);
    expect(await tiersShown($, on, "limit_7d")).toEqual([`7d at 30%: it resets at ${clock}.`, `7d at 30%: resets at ${clock}.`, `7d 30%: resets ${clock}`, `7d 30% · ${clock}`]);
  });

  // As on pace as the test above it that reaches its target: used set to the share of the window passed.
  test("explains a limit on pace in tiers down to its badge, percent used, on pace and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const resetsAt = localAt(5, 15);
    const used = Math.round((1 - (resetsAt.getTime() - START) / SEVEN_DAYS) * 100);
    const clock = `${WEEKDAYS[resetsAt.getDay()]} 3 PM`;
    await startWithLimits($, on, [sevenResettingAt(used, resetsAt)]);
    expect(await tiersShown($, on, "limit_7d")).toEqual([
      `7d at ${used}%: at this pace it reaches its target as it resets at ${clock}.`,
      `7d at ${used}%: on pace to reach its target at ${clock}.`,
      `7d ${used}%: on pace, resets ${clock}`,
      `7d ${used}% · on pace · ${clock}`,
    ]);
  });

  // The spec's under-pace reading: the 7d at 10% with 60% of its window passed, r 0.17, ~83% unused, resetting at 3 PM
  // three days on. Its short and values-only tiers are as long, so the values-only tier shows only once neither fits.
  test("explains an under-pace limit in tiers down to its badge, percent used, share unused and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(3, 15);
    stubHint(on, resetsAt.getTime() - 0.4 * SEVEN_DAYS);
    const clock = `${WEEKDAYS[resetsAt.getDay()]} 3 PM`;
    await startWithLimits($, on, [sevenResettingAt(10, resetsAt)]);
    expect(await tiersShown($, on, "limit_7d")).toEqual([
      `7d at 10%: at this pace it resets at ${clock} with ~83% unused.`,
      `7d at 10%: resets at ${clock} with ~83% unused.`,
      `7d 10%: ~83% unused at ${clock}`,
      `7d 10% · ~83% unused · ${clock}`,
    ]);
  });

  // The spec's over-pace reading: the 7d at 89% with 93 of its 168 hours passed runs out 104.5 hours in, 11h29m from now,
  // 2d15h before it resets at 3 PM three days on.
  test("explains an over-pace limit in tiers down to its badge, percent used, run-out and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(3, 15);
    stubHint(on, resetsAt.getTime() - 75 * HOUR);
    const clock = `${WEEKDAYS[resetsAt.getDay()]} 3 PM`;
    await startWithLimits($, on, [sevenResettingAt(89, resetsAt)]);
    expect(await tiersShown($, on, "limit_7d")).toEqual([
      `7d at 89%: at this pace it runs out in 11h29m, 2d15h before it resets at ${clock}.`,
      `7d at 89%: runs out in 11h29m, 2d15h before it resets at ${clock}.`,
      `7d 89%: out in 11h29m, resets ${clock}`,
      `7d 89% · out in 11h29m · ${clock}`,
    ]);
  });

  // A surface that names no width gets 80 columns, 76 for the line under the prompt: the full tier of that reading is
  // wider, its shorter tier not.
  test("explains an over-pace limit in its shorter tier on a line drawn without a viewport", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(3, 15);
    stubHint(on, resetsAt.getTime() - 75 * HOUR);
    await startWithLimits($, on, [sevenResettingAt(89, resetsAt)]);
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "PromptHint", props: { isDraft: false, isWorking: false, hint: "? for shortcuts" } });
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 89%: runs out in 11h29m, 2d15h before it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM.`);
    await ui.unmount();
  });

  // At 100% with 75 hours to its reset, the 7d has run out: any moment, the whole 3d3h to the reset before it.
  test("explains a limit running out any moment in tiers down to its badge, percent used, out now and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(3, 15);
    stubHint(on, resetsAt.getTime() - 75 * HOUR);
    const clock = `${WEEKDAYS[resetsAt.getDay()]} 3 PM`;
    await startWithLimits($, on, [sevenResettingAt(100, resetsAt)]);
    expect(await tiersShown($, on, "limit_7d")).toEqual([
      `7d at 100%: at this pace it runs out any moment, 3d3h before it resets at ${clock}.`,
      `7d at 100%: runs out any moment, 3d3h before it resets at ${clock}.`,
      `7d 100%: out any moment, resets ${clock}`,
      `7d 100% · out now · ${clock}`,
    ]);
  });

  // k 0.5, and the 5h at 20% with half its window gone reaches its 40% target as it resets at 3 PM.
  test("explains the bounded 5h on its target in tiers down to its badge, percent used, 7d out and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, localAt(0, 12, 30).getTime());
    await fedReadings($, on, [...K_HALF, [20, 2.5 * HOUR, 90, DAYS_3]]);
    expect(await tiersShown($, on, "limit_5h")).toEqual([
      "5h at 20%: at this 5h pace the 7d runs out as the 5h resets at 3 PM.",
      "5h at 20%: the 7d runs out as the 5h resets at 3 PM.",
      "5h 20%: 7d out at 3 PM",
      "5h 20% · 7d out · 3 PM",
    ]);
  });

  // k 0.5, and the 5h at 10% with half its window gone is 20% at its reset at 3 PM, which leaves 5% of the 7d.
  test("explains the bounded 5h under its target in tiers down to its badge, percent used, 7d left and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, localAt(0, 12, 30).getTime());
    await fedReadings($, on, [...K_HALF, [10, 2.5 * HOUR, 90, DAYS_3]]);
    expect(await tiersShown($, on, "limit_5h")).toEqual([
      "5h at 10%: at this 5h pace the 7d still has ~5% left when the 5h resets at 3 PM.",
      "5h at 10%: the 7d has ~5% left when the 5h resets at 3 PM.",
      "5h 10%: 7d ~5% left at 3 PM",
      "5h 10% · 7d ~5% left · 3 PM",
    ]);
  });

  // The spec's bounded reading: k 0.5, and the 5h at 20% an hour into its window reaches its 40% target in an hour, three
  // before it resets at 3 PM, when the 7d runs out. The hour can come out a hair short, 59m, as the test that warns of it allows.
  test("explains the bounded 5h over its target in tiers down to its badge, percent used, 7d run-out and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, localAt(0, 11).getTime());
    await fedReadings($, on, [...K_HALF, [20, 4 * HOUR, 90, DAYS_3]]);
    const hour = "(?:1h0m|59m)";
    expect((await tiersShown($, on, "limit_5h")).join("\n")).toMatch(
      new RegExp(
        [
          `^5h at 20%: at this 5h pace the 7d runs out in ${hour}, 3h0m before the 5h resets at 3 PM\\.`,
          `5h at 20%: the 7d runs out in ${hour}, 3h0m before the 5h resets at 3 PM\\.`,
          `5h 20%: 7d out in ${hour}, 5h resets 3 PM`,
          `5h 20% · 7d out in ${hour} · 3 PM$`,
        ].join("\n"),
      ),
    );
  });

  // k 0.5, and the 7d at 99.99% leaves the 5h at 20% a target of 20.02%, which an hour's pace reaches in seconds: any
  // moment, the whole 4h0m to the 5h's reset at 3 PM before it.
  test("explains the bounded 5h running the 7d out any moment in tiers down to its badge, percent used, 7d out now and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, localAt(0, 11).getTime());
    await fedReadings($, on, [...K_HALF, [20, 4 * HOUR, 99.99, DAYS_3]]);
    expect(await tiersShown($, on, "limit_5h")).toEqual([
      "5h at 20%: at this 5h pace the 7d runs out any moment, 4h0m before the 5h resets at 3 PM.",
      "5h at 20%: the 7d runs out any moment, 4h0m before the 5h resets at 3 PM.",
      "5h 20%: 7d out any moment, 5h resets 3 PM",
      "5h 20% · 7d out now · 3 PM",
    ]);
  });

  test("explains the used-up 7d that usage credits cover in tiers down to its badge, percent used, credits and clock", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, localAt(0, 12).getTime());
    holding(on, creditsOf(), 17);
    await startWithLimits($, on, [sevenResettingAt(100, localAt(0, 16)), fiveAt(40, localAt(0, 17))]);
    expect(await tiersShown($, on, "limit_7d")).toEqual([
      "7d at 100%: used up, usage credits cover you until it resets at 4 PM.",
      "7d at 100%: used up, credits cover you until 4 PM.",
      "7d 100%: credits cover you until 4 PM",
      "7d 100% · credits · 4 PM",
    ]);
  });

  test("explains the used-up 7d that work goes on past in tiers down to its badge, percent used, on and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const clock = named(resetsAt, "4 PM");
    await (await afterWorkWentOn($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 10, 0.6)])).unmount();
    expect(await tiersShown($, on, "limit_7d")).toEqual([`7d at 100%: used up, work goes on until it resets at ${clock}.`, `7d at 100%: used up, work goes on until ${clock}.`, `7d 100%: work goes on until ${clock}`, `7d 100% · on · ${clock}`]);
  });

  test("explains the used-up 7d refused with its reason in tiers down to its badge, percent used, used up and clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const clock = named(resetsAt, "4 PM");
    await (await refusedWith($, on, [sevenResettingAt(100, resetsAt)], REJECTED, resetsAt)).unmount();
    expect(await tiersShown($, on, "limit_7d")).toEqual([`7d at 100%: used up, ${NOT_AVAILABLE}, it resets at ${clock}.`, `7d at 100%: used up, ${NOT_AVAILABLE}, resets at ${clock}.`, `7d 100%: used up, resets ${clock}`, `7d 100% · used up · ${clock}`]);
  });

  // The refusal's reason ends the full tier only.
  test("explains the paused 5h in tiers down to its badge, percent used, paused and the 7d's clock, the reason in the full tier alone", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const clock = named(resetsAt, "4 PM");
    await (await refusedWith($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 40, 0.4)], REJECTED, resetsAt)).unmount();
    expect(await tiersShown($, on, "limit_5h")).toEqual([`5h at 40%: it is paused until the 7d resets at ${clock}, ${NOT_AVAILABLE}.`, `5h at 40%: paused until the 7d resets at ${clock}.`, `5h 40%: paused until ${clock}`, `5h 40% · paused · ${clock}`]);
  });

  test("explains the paused 5h at 100% that resets after the 7d in tiers down to its badge, percent used, paused and its clock", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const fiveResetsAt = localAt(1, 15);
    const clock = named(fiveResetsAt, "3 PM");
    await startWithLimits($, on, [sevenResettingAt(100, localAt(1, 10)), { kind: "five_hour", percentUsed: 100, resetsAt: fiveResetsAt.toISOString() }]);
    expect(await tiersShown($, on, "limit_5h")).toEqual([`5h at 100%: it is paused until the 7d and the 5h reset at ${clock}.`, `5h at 100%: paused until both reset at ${clock}.`, `5h 100%: paused until ${clock}`, `5h 100% · paused · ${clock}`]);
  });

  // A full tier without its clock, the reset not ahead, leaves it out of every tier, with the `until`, `at` or ` · ` that
  // leads into it; a verb before it stays.
  test("leaves the clock out of every tier of the used-up 7d that usage credits cover when it has no reset time", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, localAt(0, 12).getTime());
    holding(on, creditsOf(), 17);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 100 }, fiveAt(40, localAt(0, 17))]);
    expect(await tiersShown($, on, "limit_7d")).toEqual(["7d at 100%: used up, usage credits cover you.", "7d at 100%: used up, credits cover you.", "7d 100%: credits cover you", "7d 100% · credits"]);
  });

  // Its shorter tier reads as its full one.
  test("leaves the clock out of every tier of the used-up 7d that work goes on past when it has no reset time", { options: { limit_style: "gauge" } }, async ($, on) => {
    await (await afterWorkWentOn($, on, [{ kind: "seven_day", percentUsed: 100 }, reading("five_hour", 10, 0.6)])).unmount();
    expect(await tiersShown($, on, "limit_7d")).toEqual(["7d at 100%: used up, work goes on.", "7d 100%: work goes on", "7d 100% · on"]);
  });

  // The spec's example: the values-only tier, `5h 40% · paused`, is 15 characters, the short tier 14, so it reads as the
  // short one, which the line holds whole once no tier fits.
  test("leaves the clock out of every tier of the paused 5h when the 7d has no reset time, its values-only tier reading as its short one", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 100 }, FIVE_AT_40]);
    expect(await tiersShown($, on, "limit_5h")).toEqual(["5h at 40%: it is paused until the 7d resets.", "5h at 40%: paused until the 7d resets.", "5h 40%: paused"]);
  });

  // Values that widen each part of a tier, an open-ended figure as a run of 9s. At noon on Wednesday 30 September, a 7d
  // resetting a week out less a minute reads `next Wed 11:59 AM`: the `next` resetClock writes only a week out, and
  // two digits of hour and of minutes. A 5h resetting in 5 hours less a minute is a minute short of the furthest a 5h
  // reset gets. Refused, both used up at 100%, three digits, and the 7d refused with usage credits off by the
  // organization, the one reason a refusal adds words for; paying, the 7d at 100% that usage credits cover, the longer
  // used-up sentence, and the 5h at 99.9%, which rounds to 100%, with the credits at CHF 999.99 of CHF 999.99, a currency
  // whose code stands in for a symbol, running out any moment, which adds the whole time to its reset. The walk down the
  // widths shows a tier only where none above it fits, so it catches a shortest tier longer than one above it; each
  // tier's own wording is pinned by the tests that read it exactly.
  for (const [world, options] of [["refused", { limit_style: "gauge" }], ["paying", { limit_style: "gauge", usage_lookup: true }]] as const)
    test(`never shows a longer tier on a narrower line, ${world} with the longest values`, { options }, async ($, on) => {
      const now = new Date(2026, 8, 30, 12).getTime();
      const sevenResets = now + SEVEN_DAYS - 60_000;
      stubHint(on, now);
      if (world === "paying") holding(on, creditsOf({ at: now, spent: 99_999, cap: 99_999, currency: "CHF" }), 18);
      else
        holdingRefusal(on, {
          type: "assistant",
          timestamp: new Date(now - 60_000).toISOString(),
          apiError: "usage_limit_reached",
          apiErrorParams: { rate_limit_info: { rateLimitType: "seven_day", resetsAt: Math.floor(sevenResets / 1000), overageStatus: "rejected", overageDisabledReason: "org_level_disabled" } },
        });
      await startWithLimits($, on, [sevenResettingAt(100, new Date(sevenResets)), fiveAt(world === "refused" ? 100 : 99.9, new Date(now + 5 * HOUR - 60_000))]);
      for (const tag of world === "paying" ? ["limit_7d", "limit_5h", "credits"] : ["limit_7d", "limit_5h"]) {
        const lengths = (await tiersShown($, on, tag)).map((tier) => [...tier].length);
        expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
      }
    });

  // The context, turns, costs, cache and cache hits at values that widen each part of a tier, an open-ended figure as a
  // run of 9s: 1 token of a 1,000,000 window used, which leaves nearly all of it, 9,999 prompts, the main session's
  // and 99 subagents' 9,999 requests each at $999.99 for 999.99M tokens with one unpriced, which marks every figure with
  // ~, and $499.99 after a window ran out, and an hour's cache, the longer TTL, that reads and writes for $999.99. The
  // main conversation's and one of the 99 running subagents' newest request read 100.0%, a character longer than any
  // other rate, with 999 busts costing $999.99, the latest on an earlier day, which names its date. Split,
  // usage credits at CHF 999.99 since the first lookup and the cache just written; before any interval, the costs, the
  // turns and the cache hits merged and the cache cold.
  const LONGEST_SPEND = { tokens: 999_990_000, usd: 999.99, requests: 9_999, unpriced: 1, after: 499.99 };
  const LONGEST_HITS = { points: [{ at: START, rate: 100 }], busts: { count: 999, at: START - 2 * 86_400_000 - 60_000, usd: 999.99 } };
  for (const [world, options, intervals, cachedAgo, tags] of [
    ["split, the cache warm,", { usage_lookup: true }, SINCE_2H, 0, ["context", "turns", "agent_turns", "tokens", "agents", "cache", "cache_hits", "agent_cache_hits"]],
    ["before an interval, the costs, the turns and the cache hits merged and the cache cold,", { merge_costs: true, merge_turns: true, merge_cache_hits: true }, [], 120, ["context", "turns", "tokens", "cache", "cache_hits"]],
  ] as const)
    test(`never shows a longer tier on a narrower line, ${world} with the longest values`, { options }, async ($, on) => {
      on("session.turns", () => ({ value: 9_999 }));
      agentsOn(on, () => Array.from({ length: 99 }, (_, i) => subagent("running", `a${i + 1}`)));
      await splitStarted($, on, [], [...intervals], {
        context: { tokens: 1, window: 1_000_000 },
        lookup: { credits: { at: START, enabled: true, spent: 99_999, cap: 99_999, decimals: 2, currency: "CHF", capReached: false, reason: null }, creditsBase: { spent: 0 } },
        kept: {
          main: LONGEST_SPEND,
          agents: { ...LONGEST_SPEND, count: 99 },
          cache: { at: START - cachedAgo * 60_000, ttl: 3_600, read: 999.99, write: 999.99, prompt: 999_999, base: 999_999 },
          hits: LONGEST_HITS,
          bySubagent: { a1: LONGEST_HITS },
        },
      });
      for (const tag of tags) {
        const lengths = (await tiersShown($, on, tag)).map((tier) => [...tier].length);
        expect(lengths.length).toBeGreaterThan(1);
        expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
      }
    });

  // 741,200 of 967,000 usable tokens left. The shorter tier reads as the full one, so the walk shows it once.
  test("explains the context in tiers down to the tokens left of the usable ones", async ($, on) => {
    await splitStarted($, on, [], [], { context: { tokens: 225_800, window: 967_000 } });
    expect(await tiersShown($, on, "context")).toEqual(["Context: 741.2K tokens left of 967.0K.", "741.2K tokens left of 967.0K", "741.2K/967.0K left"]);
  });

  // One reading, the 7d at 10% resetting 40% of a window after START, drawn with the clock at two times: at 60% of the
  // window passed r is 0.17, 83% unused, and at 61% passed, 1h41m later, r is 0.16, 84% unused. The percent used stays
  // at the reading's 10%, so only the clock moves the pace.
  for (const [advancedBy, unused] of [
    [0, 83],
    [0.01 * SEVEN_DAYS, 84],
  ] as const)
    test(`draws the same 7d reading at the clock's time as ${unused}% unused`, { options: { limit_style: "gauge" } }, async ($, on) => {
      const resetsAt = new Date(START + 0.4 * SEVEN_DAYS);
      stubHint(on, START);
      // Moved before the session starts: once it has, each 100 ms frame of the tick would run on the way.
      await clockOn(on).advance(advancedBy);
      await startWithLimits($, on, [sevenResettingAt(10, resetsAt)]);
      const ui = await mountHint($);
      expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 10%: at this pace it resets at ${CLOCK} with ~${unused}% unused\\.$`));
      await ui.unmount();
    });

  // With half the 7d gone, 52% is r 1.04, within 0.05 of 1, and 53% is r 1.06, just past it.
  for (const [title, used, shown, hidden] of [
    ["explains a limit within 0.05 of its pace as reaching its target as it resets", 52, /reaches its target as it resets/, /runs out|unused/],
    ["explains a limit just over 0.05 past its pace as running out, not on pace", 53, /runs out/, /on pace/],
  ] as const)
    test(title, { options: { limit_style: "gauge" } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [reading("seven_day", used, 0.5)]);
      const ui = await mountHint($);
      const explanation = await explanationOf(ui, "limit_7d");
      expect(explanation).toMatch(shown);
      expect(explanation).not.toMatch(hidden);
      await ui.unmount();
    });

  // 51% with 5% of the 7d gone is over pace: a tenth of the window no longer waits for the pace to show.
  test("explains a limit with its pace while less than a tenth of its window has passed", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 51, 0.05)]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_7d")).toMatch(/^7d at 51%: at this pace it runs out in \d+[hdm]/);
    await ui.unmount();
  });

  // Over pace with a usable reading: classic draws no pace, so its words say none; lanes is a pace style and says it.
  for (const [style, shown] of [
    ["classic", new RegExp(`^7d at 51%: it resets at ${CLOCK}\\.$`)],
    ["lanes", new RegExp(`^7d at 51%: at this pace it runs out in \\d+d\\d+h, 2d10h before it resets at ${CLOCK}\\.$`)],
  ] as const)
    test(`explains an over-pace limit ${style === "classic" ? "with no pace words" : "with its pace"} at limit_style ${style}`, { options: { limit_style: style } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [reading("seven_day", 51, 1 / 3)]);
      const ui = await mountHint($);
      expect(await explanationOf(ui, "limit_7d")).toMatch(shown);
      await ui.unmount();
    });

  // The 5h's coupling to the 7d. Each reading is 5h used, its reset, 7d used and its reset, the resets in ms from the
  // test's start. The first starts the session, each later one comes in a response, and the last is a second old.
  type Reading = [five: number, fiveResetsIn: number, seven: number, sevenResetsIn: number];
  const DAYS_3 = 72 * HOUR;
  const fedReadings = async ($: Engine, on: On, readings: Reading[]) => {
    const start = clockOn(on).now();
    const limitsOf = ([five, fiveIn, seven, sevenIn]: Reading): SessionRateLimit[] => [
      { kind: "five_hour", percentUsed: five, resetsAt: new Date(start + fiveIn).toISOString() },
      { kind: "seven_day", percentUsed: seven, resetsAt: new Date(start + sevenIn).toISOString() },
    ];
    const [first, ...rest] = readings.map(limitsOf);
    // One array the session's usage answers from, so a poll between two responses reads the latest of them again.
    const limits = [...(first ?? [])];
    // Core echoes what moved.
    on("session.measure", (_$, e) => ({ changed: e.changed }));
    await startWithLimits($, on, limits);
    for (const next of rest) {
      limits.splice(0, limits.length, ...next);
      await $.session.measure({ context: { window: 1_000_000 }, rateLimits: next, changed: ["rateLimits"] });
    }
  };

  // 10% to 25% of the 5h while the 7d goes 40.0% to 41.5%: k 0.1. A later 5h window at 5% with the 7d at 96% has 4% of
  // the 7d left, 40 points of 5h at k 0.1: a target of 45%. At 60% of that window, r is 5 / 27, under pace: 5% reaches
  // 8.3% by the reset, which costs the 7d 0.3 of its 4%, ~4% left.
  test("measures k from a 15-point 5h rise within one window and bounds a later window's 5h target by it", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, HOUR, 40, DAYS_3],
      [25, HOUR, 41.5, DAYS_3],
      [5, 2 * HOUR, 96, DAYS_3],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toContain("the 7d still has ~4% left when the 5h resets");
    await ui.unmount();
  });

  // 10% to 10.4% of the 5h while the 7d goes 40% to 41%: k 1 / 0.4, 2.5, a rise of under a point counts. The 5h's target is
  // 10.4 + 59 / 2.5 = 34%. At 60% of its window, r is 10.4 / 20.4, under pace, and 7d has 59 - 2.5 * 6.93 = ~42% left.
  test("measures k from a 0.4-point 5h rise and bounds the 5h target by it", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, 2 * HOUR, 40, DAYS_3],
      [10.4, 2 * HOUR, 41, DAYS_3],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: at this 5h pace the 7d still has ~42% left when the 5h resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // k 0.1 from the first two readings. The third reading's 5h is back at the window's first 10% while the 7d reads 96%: a
  // rise of 0 that takes no sample, so k stays 0.1 and the 5h's target is 10 + 4 / 0.1 = 50%. At 60% of the window 10% is
  // under pace, and the 7d has 4 - 0.1 * 6.67 = ~3% left. A sample would divide by the zero rise.
  test("leaves k unchanged by a 5h rise of 0", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, 2 * HOUR, 40, DAYS_3],
      [25, 2 * HOUR, 41.5, DAYS_3],
      [10, 2 * HOUR, 96, DAYS_3],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: at this 5h pace the 7d still has ~3% left when the 5h resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // k 0.1 from the first two readings. The third has the 5h 15 points above the window's first 10%, and the 7d 2 points below
  // its first 40%: a sample of -2 / 15 would make k negative, and the 5h's target below its use. No sample is taken, so k
  // stays 0.1, the target stays 100%, and at 60% of the window 25% is ~58% unused.
  test("leaves k unchanged by a 7d drop during a 5h rise", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, 2 * HOUR, 40, DAYS_3],
      [25, 2 * HOUR, 41.5, DAYS_3],
      [25, 2 * HOUR, 38, DAYS_3],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toContain("~58% unused");
    await ui.unmount();
  });

  // 10% to 25% of the 5h while the 7d goes 80% to 92%. With its reset moved 60 seconds the pair gives no k: the 5h's
  // target stays 100%, and at 60% of its window 25% is ~58% unused. Taken as a sample, k 0.8 would make it 35%, over pace.
  test("takes no sample of k across a 7d reset that moved by 60 seconds", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, 2 * HOUR, 80, DAYS_3],
      [25, 2 * HOUR, 92, DAYS_3 + 60_000],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toContain("~58% unused");
    await ui.unmount();
  });

  // The same pair with the 7d's reset moved 59 seconds is one 7d window: k is 12 / 15, 0.8, which leaves the 5h 8% of the
  // 7d's worth, 10 points: a target of 35%, which 25% at 60% of its window is over.
  test("takes a sample of k across a 7d reset that moved by under 60 seconds", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, 2 * HOUR, 80, DAYS_3],
      [25, 2 * HOUR, 92, DAYS_3 + 59_000],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(/the 7d runs out in \d+h\d+m, 4[78]m before the 5h resets/);
    await ui.unmount();
  });

  // 10% to 20% of the 5h while the 7d goes 40% to 45%: k 0.5. A later 5h window at 20% with the 7d at 90%, which resets
  // days after it: 20 + 10 / 0.5, a target of 40%. At 60% of the window r is 20 / 24, under pace with ~17% unused: 2 of
  // the 10 halves left of the pipe. Against 100% it would be 7.
  test("draws the 5h gauge against the target the 7d can still pay for", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, HOUR, 40, DAYS_3],
      [20, HOUR, 45, DAYS_3],
      [20, 2 * HOUR, 90, DAYS_3],
    ]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("    █│     ");
    await ui.unmount();
  });

  // The two readings of a 5h window that measure k 0.5, as above; a later window's reading follows them.
  const K_HALF: Reading[] = [
    [10, HOUR, 40, DAYS_3],
    [20, HOUR, 45, DAYS_3],
  ];
  const SLATE = "#94a3b8";
  const AMBER = "#fbbf24";

  // The par left is what the target leaves by now: at a target of 40% with 60% of the window gone, 76%, 7 of the 10
  // cells of the time lane; the usage, 20%, is 0.4 cells behind the par, 24%, which spares none. Against 100% the par
  // left would be 40%, 4 cells, and the usage 4 cells behind par would draw 4 spare cells.
  test("draws the 5h lanes' time lane at the par left of the target the 7d can still pay for", { options: { limit_style: "lanes" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [20, 2 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    const lanes = await limitTagOf(ui, "five_hour");
    expect(lanes.backgrounds.filter((c) => c !== GREY)).toHaveLength(7);
    expect(lanes.colors).not.toContain(SPARE);
    await ui.unmount();
  });

  // The same reading's par left, 76%, rounds to 8 of the 10 cells: the notch sits on the 9th's left edge. Against 100%
  // it would sit on the 5th's.
  test("notches the 5h lane at the par left of the target the 7d can still pay for", { options: { limit_style: "notch" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [20, 2 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar.indexOf("▏")).toBe(8);
    await ui.unmount();
  });

  // A later 5h window at 37% halfway through, the 7d at 90%: a target of 57%, which 37% is over, r 1.3. Its par left,
  // 71.5%, is 7 cells (notch, rounded); the usage left, 63%, is 6, so the 7th cell is spent ahead of pace, amber.
  // Against 100% it would be under pace: a par left of 50%, 5 cells, the 6th cell slate.
  for (const [style, notched] of [["notch", 7]] as const)
    test(`draws the 5h ${style} over pace, amber, against the target the 7d can still pay for`, { options: { limit_style: style } }, async ($, on) => {
      stubHint(on, START);
      await fedReadings($, on, [...K_HALF, [37, 2.5 * HOUR, 90, DAYS_3]]);
      const ui = await mountHint($);
      const tag = await limitTagOf(ui, "five_hour");
      expect(tag.backgrounds[6]).toBe(AMBER);
      expect(tag.backgrounds).not.toContain(SLATE);
      expect(tag.bar.indexOf("▏")).toBe(notched);
      await ui.unmount();
    });

  // The same reading on lanes: the par left, 71.5%, lights 7 cells of the time lane. The par is 28.5%, so the usage is
  // 0.85 cells ahead, which impacts the last of the token lane's 6 cells, amber. Against 100% it would be 1.3 cells
  // behind, and that cell spare.
  test("draws the 5h lanes over pace, amber, against the target the 7d can still pay for", { options: { limit_style: "lanes" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [37, 2.5 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    const lanes = await limitTagOf(ui, "five_hour");
    expect(lanes.colors.filter((c) => c !== GREY)).toHaveLength(6);
    expect(lanes.colors[5]).toBe(AMBER);
    expect(lanes.backgrounds.filter((c) => c !== GREY)).toHaveLength(7);
    expect(lanes.colors).not.toContain(SPARE);
    await ui.unmount();
  });

  // 10% to 24% of the 5h while the 7d goes 80% to 89%: k 9 / 14. The 7d resets in 1 hour, before the 5h window ends in
  // 3, so the 5h's target stays 100%: at 40% of its window 24% is ~40% unused. Bounded, it would be 41%, over pace.
  test("keeps the 5h target at 100% when the 7d resets before the 5h window ends", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [
      [10, 3 * HOUR, 80, HOUR],
      [24, 3 * HOUR, 89, HOUR],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toContain("~40% unused");
    await ui.unmount();
  });

  // A session's first reading measures no k: with the 7d at 90%, the 5h's target is still 100%, and at 60% of its window
  // 20% is ~67% unused.
  test("keeps the 5h target at 100% until this session has measured k", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [[20, 2 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toContain("~67% unused");
    await ui.unmount();
  });

  // k 0.5 and the 7d at 90%, resetting days after the 5h window: the 5h's target is 40% at 20%, 30% at 10%. The sentence
  // names the 7d at the 5h's pace. The clock decides a minute of a time counted from now, so `1h0m` may read `59m`.
  // 20% with 1 hour of the 5h's 5 gone reaches 40% 1 hour from now, 3 before it resets.
  test("explains the bounded 5h over its target with when the 7d runs out and how long before the 5h resets that is", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [20, 4 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 20%: at this 5h pace the 7d runs out in (?:1h0m|59m), (?:3h0m|2h59m) before the 5h resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // The same reading warns: the bounded 5h reaches its 40% target in 1 hour, 3 before it resets, and the warning names the 7d.
  test("warns of a bounded 5h that reaches its target before it resets with the sentence that names the 7d", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [20, 4 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    const explain = must(await ui.find({ type: "Box", key: "explain" }), "the explanation line");
    expect(shownIn(explain)).toMatch(new RegExp(`^\\uf071 5h at 20%: at this 5h pace the 7d runs out in (?:1h0m|59m), (?:3h0m|2h59m) before the 5h resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // 10% with half the window gone is 20% at the reset, 10 points of 5h that cost the 7d 5: 5% of it is left.
  test("explains the bounded 5h under its target with the share of the 7d left when it resets", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [10, 2.5 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: at this 5h pace the 7d still has ~5% left when the 5h resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // 20% with half the window gone reaches 40% as it resets: r is 1.
  test("explains the bounded 5h on its target as the 7d running out as the 5h resets", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [20, 2.5 * HOUR, 90, DAYS_3]]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 20%: at this 5h pace the 7d runs out as the 5h resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // While the 7d is used up the 5h cannot be spent. 10% of the 5h with 60% of its window gone would fill 8 halves left of
  // the pipe; paused it draws as a gauge without a pace. The 7d resets in 52.5 hours.
  const SEVEN_USED_UP = { kind: "seven_day", percentUsed: 100, resetsAt: new Date(START + 52.5 * HOUR).toISOString() } satisfies SessionRateLimit;
  test("draws the 5h gauge paused, empty with its pipe dim, while the 7d is at 100%", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [SEVEN_USED_UP, reading("five_hour", 10, 0.6)]);
    const ui = await mountHint($);
    const gauge = await limitTagOf(ui, "five_hour");
    expect(gauge.badge).toBe(" 5h 10% ");
    expect(gauge.bar).toBe("     │     ");
    expect(gauge.colors).toEqual([...Array(5).fill(GREY), DIM, ...Array(5).fill(GREY)]);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: it is paused until the 7d resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // With k measured and the 7d at 100%, the 5h's target is its own percent used: at 0% its pace would be 0 / 0. Paused,
  // it draws none, so no NaN reaches the gauge or the words. The 7d resets in 3 days.
  test("draws the 5h at 0% paused with no NaN once k is measured and the 7d is at 100%", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await fedReadings($, on, [...K_HALF, [0, 2 * HOUR, 100, DAYS_3]]);
    const ui = await mountHint($);
    const gauge = await limitTagOf(ui, "five_hour");
    expect(gauge.badge).toBe(" 5h 0% ");
    expect(gauge.colors).toEqual([...Array(5).fill(GREY), DIM, ...Array(5).fill(GREY)]);
    const explanation = await explanationOf(ui, "limit_5h");
    expect(explanation).not.toContain("NaN");
    expect(explanation).toMatch(new RegExp(`^5h at 0%: it is paused until the 7d resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // Paused, neither lane of `lanes` nor the usage of `notch` draws, dim or lit, and the notch is gone.
  for (const [style, bar] of [["lanes", "▀".repeat(10)], ["notch", " ".repeat(10)]] as const)
    test(`draws the 5h ${style} paused with every cell empty while the 7d is at 100%`, { options: { limit_style: style } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [SEVEN_USED_UP, reading("five_hour", 10, 0.6)]);
      const ui = await mountHint($);
      const tag = await limitTagOf(ui, "five_hour");
      expect(tag.bar).toBe(bar);
      expect([...tag.colors, ...tag.backgrounds]).toEqual(Array(20).fill(GREY));
      await ui.unmount();
    });

  // Classic draws no pace, so a used-up 7d leaves its 5h bars as they were: 10% used lights 9 of 10 bottom halves, and
  // 45% of the window still to go 4 top halves. Its explanation says nothing of a pause.
  test("leaves the classic 5h bars and explanation as they were while the 7d is at 100%", async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [SEVEN_USED_UP, reading("five_hour", 10, 0.55)]);
    const ui = await mountHint($);
    expect(litCells(elements(must(await ui.find({ type: "Box", key: "five_hour" }), "the 5h tag").children).slice(1))).toBe("BBBBUUUUU_");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: it resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // The 5h names its own reset, tomorrow at 3 PM, and not the used-up 7d's, in 3 days at 9 AM.
  test("names the classic 5h's own reset, not the 7d's, while the 7d is at 100%", async ($, on) => {
    stubHint(on, START);
    const fiveResetsAt = localAt(1, 15);
    await startWithLimits($, on, [sevenResettingAt(100, localAt(3, 9)), { kind: "five_hour", percentUsed: 10, resetsAt: fiveResetsAt.toISOString() }]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 10%: it resets at ${WEEKDAYS[fiveResetsAt.getDay()]} 3 PM.`);
    await ui.unmount();
  });

  // This session last heard the 7d at 80%, but another session's transcript has its refusal on the 7d, resetting in 52.5
  // hours: the 7d is used up all the same.
  test("draws the 5h gauge paused while a refusal on the 7d is in force below 100%", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const refusal = JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      apiError: "usage_limit_reached",
      quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor((clockOn(on).now() + 52.5 * HOUR) / 1000) },
    });
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("process.run", (_$, e) => ({
      value: { exitCode: e.argv[0] === "sh" ? 0 : 1, stdout: e.argv[0] === "sh" ? `${refusal}\n` : "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
    }));
    await startWithLimits($, on, [{ ...SEVEN_USED_UP, percentUsed: 80 }, reading("five_hour", 10, 0.6)]);
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: it is paused until the 7d resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // The run-out warning reads the limits as the tags do and speaks the explanation's sentence. The warning is what the
  // explanation line shows in its flow, after its sign.
  const warnedOf = async ($: Engine, on: On, limits: SessionRateLimit[]) => {
    stubHint(on, START);
    await startWithLimits($, on, limits);
    const ui = await mountHint($);
    const warning = shownIn(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line"));
    await ui.unmount();
    return warning;
  };

  // The 7d at 89% with its reset 3 days out at 3 PM local is over pace by more than 0.05 whatever the time of day, so the
  // warning shows for it, and the hover on the 7d tag reveals what it says. Both are read from one drawing of the line.
  for (const style of ["gauge", "lanes", "notch"])
    test(`says in the warning what the hovered 7d explanation says, at limit_style ${style}`, { options: { limit_style: style } }, async ($, on) => {
      stubHint(on, START);
      await startWithLimits($, on, [sevenResettingAt(89, localAt(3, 15))]);
      const ui = await mountHint($);
      const [warning, ...overlays] = elements(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line").children);
      const hovered = flat(overlays.find((e) => scopeOf(e) === "explain-limit_7d"));
      expect(flat(warning)).toBe(`\uf071 ${hovered}`);
      expect(hovered).toMatch(/^7d at 89%: at this pace it runs out in /);
      await ui.unmount();
    });

  // The 7d at 99.99% with about half its window passed: its run-out falls under a minute from now, so it warns as any moment.
  test("warns of a limit whose run-out falls under a minute from now as running out any moment", async ($, on) => {
    const resetsAt = localAt(3, 15);
    expect(await warnedOf($, on, [sevenResettingAt(99.99, resetsAt)])).toMatch(new RegExp(`^\\uf071 7d at 100%: at this pace it runs out any moment, \\d+d\\d+h before it resets at ${WEEKDAYS[resetsAt.getDay()]} 3 PM\\.$`));
  });

  // The 7d at 100% pauses the 5h, which is at 70% with 2 hours to its reset, over pace: it does not
  // warn, in a style that draws the pause and in classic, which does not.
  for (const style of ["classic", "gauge"])
    test(`does not warn of a 5h paused while the 7d is at 100%, at limit_style ${style}`, { options: { limit_style: style } }, async ($, on) => {
      const fiveAt70 = { kind: "five_hour", percentUsed: 70, resetsAt: new Date(START + 2 * HOUR).toISOString() } satisfies SessionRateLimit;
      expect(await warnedOf($, on, [SEVEN_USED_UP, fiveAt70])).toBe("");
    });

  // Half the 7d gone and 51.4% used is r 1.03: over pace, though the hover reads it as on pace, reaching its target as it
  // resets. The warning still shows, with the sentence for a limit that runs out.
  test("warns of a limit just over its pace with the sentence that says it runs out, where the hover says on pace", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 51.4, 0.5)]);
    const ui = await mountHint($);
    const [warning, ...overlays] = elements(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line").children);
    expect(flat(overlays.find((e) => scopeOf(e) === "explain-limit_7d"))).toMatch(/reaches its target as it resets/);
    expect(flat(warning)).toMatch(/^\uf071 7d at 51%: at this pace it runs out in /);
    await ui.unmount();
  });

  // A session refused on the 7d until tomorrow counts as at 100%, though its last reading was 98% and over pace.
  test("does not warn of a 7d another session was refused on, whose last reading is over pace", async ($, on) => {
    stubHint(on, START);
    const refusal = JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      apiError: "usage_limit_reached",
      quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor((clockOn(on).now() + 24 * HOUR) / 1000) },
    });
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("process.run", (_$, e) => ({
      value: { exitCode: e.argv[0] === "sh" ? 0 : 1, stdout: e.argv[0] === "sh" ? `${refusal}\n` : "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
    }));
    await startWithLimits($, on, [sevenResettingAt(98, localAt(3, 15))]);
    const ui = await mountHint($);
    // Until the refusal is read the 98% warns, so wait for it: the 7d's explanation then reads it at 100%.
    await caughtUp(on, ui);
    expect(await explanationOf(ui, "limit_7d")).toMatch(/^7d at 100%/);
    expect(shownIn(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line"))).toBe("");
    await ui.unmount();
  });

  // A value on the grey says hovering shows more. Every chip has an explanation, so its value stands on the grey while
  // the explanation line can show it, the turns before any subagent and a cold cache included, and never without it.
  const valueBackgrounds = async (ui: { find: Mounted["find"] }, key: string) =>
    elements(elements(must(await ui.find({ type: "Box", key }), `the ${key} chip`).children)[1]?.children ?? []).map((glyph) => glyph.props.backgroundColor);
  for (const [title, options, agents, cachedAgo, keys, grey] of [
    ["keeps each chip's value on the grey while explain_row is on, the turns before any subagent and a cold cache included", {}, false, 120, ["turns", "tokens", "cache"], "#373a48"],
    ["keeps each chip's value on the grey while explain_row is on, the subagents' turns and costs and a warm cache included", {}, true, 10, ["turns", "agent_turns", "tokens", "agents", "cache"], "#373a48"],
    ["stands no chip's value on the grey with explain_row off", { explain_row: false }, true, 10, ["turns", "agent_turns", "tokens", "agents", "cache"], undefined],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await explained($, on, { agents, cachedAgo });
      for (const key of keys) expect(new Set(await valueBackgrounds(ui, key))).toEqual(new Set([grey]));
      await ui.unmount();
    });

  test("still reveals each tag's explanation in the explanation line with limit_forecast off, which shows no warning", { options: { limit_forecast: false } }, async ($, on) => {
    const ui = await explained($, on);
    expect(shownIn(must(await ui.find({ type: "Box", key: "explain" }), "the explanation line"))).toBe("");
    expect((await explanationsIn(ui)).map(scopeOf)).toEqual(EXPLAINED.map(([tag]) => `explain-${tag}`));
    await ui.unmount();
  });

  // The scope is the plugin's across sites, so a tag above the prompt reveals its explanation in the line under it.
  test("reveals the explanation of a tag in a row above the prompt in the explanation line under it", { options: { layout: `${STATUS};prompt;${GIT};fresh;compact;explain` } }, async ($, on) => {
    const below = await explained($, on);
    expect(await below.find({ type: "Box", key: "context" })).toBeUndefined();
    expect((await explanationsIn(below)).map(scopeOf)).toContain("explain-context");
    await below.unmount();
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    expect(await drawnTag(above, "context")).toMatchObject({ hover: { scope: "explain-context" } });
    await above.unmount();
  });

  const idle = [subagent("completed")];
  const working = [subagent("running")];
  for (const [title, files, offered, lastAgo, options, agents, prompted, handoffBefore = 0.5, ahead = 0] of [
    ["offers a fresh session from this session's handoff file once the cache is cold", ["HANDOFF-2026-10-16-0900.md", "HANDOFF-2026-10-16-1200.md"], true, 120, {}, idle],
    ["offers none from a handoff file older than the session", ["HANDOFF-2026-10-16-0900.md"], false, 120, {}, idle],
    // Warm, the next prompt reads the 1,000,000 tokens for $0.20, less than the fresh start's $0.24.
    ["offers none while the cache is warm and reading it costs less than a fresh start", ["HANDOFF-2026-10-16-1200.md"], false, 10, {}, idle],
    ["offers none once the person has prompted since a handoff, with the cache warm", ["HANDOFF-2026-10-16-1200.md"], false, 10, {}, idle, true],
    ["offers none when the person turned fresh_start off", ["HANDOFF-2026-10-16-1200.md"], false, 120, { fresh_start: false }, idle],
    ["offers none while a subagent is at work", ["HANDOFF-2026-10-16-1200.md"], false, 120, {}, working],
    // The handoff's file is written before the reply that closes its turn: half a minute is that reply, four minutes still is.
    ["offers a handoff only its own closing reply follows, up to five minutes after the file", ["HANDOFF-2026-10-16-1200.md"], true, 120, {}, idle, false, 4],
    ["offers none from a handoff that later requests have moved past, once the cache is cold", ["HANDOFF-2026-10-16-1200.md"], false, 120, {}, idle, false, 60],
    ["offers none from a handoff that later requests have moved past, with the cache warm", ["HANDOFF-2026-10-16-1200.md"], false, 10, {}, idle, false, 60],
    // The cache is cold by the engine's clock, two hours past START, by which it is still warm.
    ["offers one once the engine's clock has the cache cold", ["HANDOFF-2026-10-16-1200.md"], true, 10, {}, idle, false, 0.5, 120],
  ] as const)
  test(title, { options }, async ($, on) => {
    // The engine's clock runs `ahead` minutes past START, which times the transcript and the files.
    const clock = clockOn(on, START + ahead * 60_000);
    stubHint(on);
    // The session's first request had a 20,000-token prompt; its last, two hours ago, wrote 1,000,000 for an hour: cold,
    // and $8.00 to write again on Opus 5.5. The 0900 file is from before this session started, the 1200 one (40,000
    // bytes, about 10,000 tokens) after: fresh from it is 30,000 tokens at the same rate, $0.24.
    const written = (tokens: number) => ({ input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: tokens } });
    const row = (id: string, minutesAgo: number, tokens: number) =>
      JSON.stringify({ type: "assistant", requestId: id, timestamp: new Date(START - minutesAgo * 60_000).toISOString(), message: { model: "claude-opus-5-5", usage: written(tokens) } });
    const transcript = [row("r1", 150, 20_000), row("r2", lastAgo, 1_000_000)].join("\n");
    const file = (name: string, mtimeMs: number) => ({ name, kind: "file" as const, size: 40_000, mtimeMs, isLink: false });
    // The 0900 file is older than the session; the others were written `handoffBefore` minutes before its last request.
    const handoffAt = START - (lastAgo + handoffBefore) * 60_000;
    const ran: string[] = [];
    const sent: { text: string; origin: object; afterClear: boolean }[] = [];
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 5_000, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("session.root", () => ({ value: "/work" }));
    agentsOn(on, () => agents);
    on("fs.list", () => ({ value: [...files.map((name) => file(name, name.endsWith("0900.md") ? 1_000 : handoffAt)), file("README.md", 9_500)] }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      yield { stream: "stdout", text: transcript };
      return { value: { code: 0, signal: null } };
    });
    on("command.run", (_$, e) => {
      ran.push(e.command);
      return { text: "" };
    });
    on("prompt.submit", (_$, e) => {
      sent.push({ text: e.text, origin: e.origin, afterClear: ran.includes("clear") });
      return { text: e.text };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    if (prompted) await typeAtComposer($, "go on");
    const ui = await mountHint($);
    // The handoff file is looked for at a poll, every 2 s.
    await clock.advance(2_000);
    await caughtUp(on, ui);
    const button = (await ui.findAll({ type: "Button", key: "resume" }))[0];
    if (!offered) {
      expect(button).toBeUndefined();
      return ui.unmount();
    }
    expect(button).toBeDefined();
    expect(await ui.find({ type: "Text", text: /^ Cache cold: next message \$8\.00, fresh start ~\$0\.24 $/ })).toBeDefined();
    // Its own line, led by a red $ where the engine's line has its mode glyph.
    // (The cost chips draw their own $ glyphs, on the chips' grey; this one stands bare.)
    const marks = await ui.findAll({ type: "Text", text: "$" });
    expect(marks.some((t) => t.props.color === "#f87171" && t.props.backgroundColor === undefined)).toBe(true);
    // The button's face is one Text, half-block bars at both ends, so a pointer over it inverts all of it.
    expect((await ui.find({ type: "Text", text: /^▌ .* Start fresh ▐$/ }))?.props).toMatchObject({ color: "#c7d2fe", backgroundColor: "#4f46e5" });
    // The cross after it is the secondary look.
    expect((await ui.find({ type: "Text", text: "▌ ✕ ▐" }))?.props).toMatchObject({ color: "#cbd5e1", backgroundColor: "#334155" });
    await ui.press({ key: "resume" });
    expect(ran).toEqual(["clear"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("/work/HANDOFF-2026-10-16-1200.md");
    expect(sent[0]?.afterClear).toBe(true);
    // The prompt is the mod's own, which the model reads under the plugin's name, not the person's words.
    expect(sent[0]?.origin).toMatchObject({ kind: "plugin", name: "cockpit" });
    expect(sent[0]?.origin).not.toHaveProperty("asUser");
    await ui.unmount();
    // A draft in the prompt keeps the line, and its cross hides it.
    const drafting = await mountHint($, true);
    expect((await drafting.findAll({ type: "Button", key: "resume" }))[0]).toBeDefined();
    await drafting.press({ key: "dismiss" });
    expect((await drafting.findAll({ type: "Button", key: "resume" }))[0]).toBeUndefined();
    await drafting.unmount();
  });

  // The cold cache of the fresh-start tests above, with fs.list answering by the folder's path from `listed`, read at
  // each call so a test can change it: the names, newest first and a minute apart, all written since the session
  // started; a string, which the listing is denied with, as when a folder cannot be listed; or nothing, which leaves the
  // listing to the file system, where the folder does not exist. `poll` lets one poll look for the handoff file and
  // says whether the Start fresh button shows; `start` presses it and gives the prompt it sends.
  async function handoffOffer($: Engine, on: On, listed: Record<string, readonly string[] | string>) {
    const clock = clockOn(on, START);
    stubHint(on);
    const written = (tokens: number) => ({ input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: tokens } });
    const row = (id: string, minutesAgo: number, tokens: number) =>
      JSON.stringify({ type: "assistant", requestId: id, timestamp: new Date(START - minutesAgo * 60_000).toISOString(), message: { model: "claude-opus-5-5", usage: written(tokens) } });
    const transcript = [row("r1", 150, 20_000), row("r2", 120, 1_000_000)].join("\n");
    const sent: string[] = [];
    const toasts: string[] = [];
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 5_000, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("session.root", () => ({ value: "/work" }));
    agentsOn(on, () => [subagent("completed")]);
    on("fs.list", (_$, e, next) => {
      const names = listed[e.path];
      if (names === undefined) return next(e);
      if (typeof names === "string") return { deny: names };
      return { value: names.map((name, i) => ({ name, kind: "file" as const, size: 40_000, mtimeMs: START - (120.5 + i) * 60_000, isLink: false })) };
    });
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      yield { stream: "stdout", text: transcript };
      return { value: { code: 0, signal: null } };
    });
    on("command.run", () => ({ text: "" }));
    on("prompt.submit", (_$, e) => {
      sent.push(e.text);
      return { text: e.text };
    });
    on("ui.toast", (_$, e) => {
      toasts.push(e.text);
      return { value: undefined };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const poll = async () => {
      await clock.advance(2_000);
      await caughtUp(on, ui);
      return (await ui.findAll({ type: "Button", key: "resume" }))[0] !== undefined;
    };
    const start = async () => {
      await ui.press({ key: "resume" });
      return sent[0];
    };
    return { ui, poll, start, toasts };
  }

  test("offers the handoff file in the folder handoff_file names under the root, and none at the root", { options: { handoff_file: "docs/handoffs/*.md" } }, async ($, on) => {
    const offer = await handoffOffer($, on, { "/work": ["HANDOFF-2026-10-16-1200.md"], "/work/docs/handoffs": ["next.md", "notes.txt"] });
    expect(await offer.poll()).toBe(true);
    expect(await offer.start()).toContain("/work/docs/handoffs/next.md");
    await offer.ui.unmount();
  });

  for (const [title, handoff_file, listed, offered] of [
    ["offers the handoff file in an absolute folder handoff_file names", "/tmp/handoffs/handoff-*.md", { "/work": ["HANDOFF-2026-10-16-1200.md"], "/tmp/handoffs": ["handoff-1.md"] }, "/tmp/handoffs/handoff-1.md"],
    ["offers none from a file the default pattern does not match, which is case-sensitive", "HANDOFF-*.md", { "/work": ["handoff-notes.md"] }, undefined],
    ["matches ? in handoff_file to exactly one character", "NEXT-?.md", { "/work": ["NEXT-12.md", "NEXT-1.md"] }, "/work/NEXT-1.md"],
    ["matches * in handoff_file to no character too", "NEXT*.md", { "/work": ["NEXT.md"] }, "/work/NEXT.md"],
    ["matches . in handoff_file only to itself", "next.md", { "/work": ["nextXmd", "next.md"] }, "/work/next.md"],
    ["matches the regex metacharacters in handoff_file only to themselves", "a+(b)[c]{1}^$|\\d.md", { "/work": ["aa(b)c1|5.md", "a+(b)[c]{1}^$|\\d.md"] }, "/work/a+(b)[c]{1}^$|\\d.md"],
    // An invalid value reads as the default, HANDOFF-*.md at the project's root.
    ["reads an empty handoff_file as the default", "", { "/work": ["HANDOFF-2026-10-16-1200.md"] }, "/work/HANDOFF-2026-10-16-1200.md"],
    ["reads a handoff_file of only spaces as the default", "  ", { "/work": ["HANDOFF-2026-10-16-1200.md"] }, "/work/HANDOFF-2026-10-16-1200.md"],
    ["reads a handoff_file ending in / as the default", "docs/handoffs/", { "/work": ["HANDOFF-2026-10-16-1200.md"], "/work/docs/handoffs": ["next.md"] }, "/work/HANDOFF-2026-10-16-1200.md"],
    ["reads a handoff_file with * in its folder as the default", "docs/*/HANDOFF.md", { "/work": ["HANDOFF-2026-10-16-1200.md"], "/work/docs/*": ["HANDOFF.md"] }, "/work/HANDOFF-2026-10-16-1200.md"],
    ["reads a handoff_file with ? in its folder as the default", "docs/hand?ffs/next.md", { "/work": ["HANDOFF-2026-10-16-1200.md"], "/work/docs/hand?ffs": ["next.md"] }, "/work/HANDOFF-2026-10-16-1200.md"],
    ["reads a handoff_file at the filesystem's root with / as its folder", "/HANDOFF-*.md", { "/": ["HANDOFF-1.md"] }, "/HANDOFF-1.md"],
    // The prompt Start fresh sends names the file, and a control character or line separator in it would break that prompt.
    ...(["\n", "\u0000", "\u001f", "\u007f", "\u009f", "\u2028", "\u2029"] as const).map((c) => [`offers the next newest handoff file over one with U+${c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()} in its name`, "HANDOFF-*.md", { "/work": [`HANDOFF-a${c}b.md`, "HANDOFF-2026-10-16-1200.md"] }, "/work/HANDOFF-2026-10-16-1200.md"] as const),
    ["offers none when the only matching file has a line break in its name", "HANDOFF-*.md", { "/work": ["HANDOFF-a\nb.md"] }, undefined],
    ["offers a handoff file with spaces in its name", "HANDOFF-*.md", { "/work": ["HANDOFF-my notes.md"] }, "/work/HANDOFF-my notes.md"],
  ] as const)
  test(title, { options: { handoff_file } }, async ($, on) => {
    const offer = await handoffOffer($, on, listed);
    expect(await offer.poll()).toBe(offered !== undefined);
    if (offered !== undefined) expect(await offer.start()).toBe(`Continue from the handoff in ${offered}: read it, then pick up the work where it leaves off.`);
    expect(offer.toasts).toEqual([]);
    await offer.ui.unmount();
  });

  for (const [what, gone] of [
    ["is removed", undefined],
    ["can no longer be listed", "denied"],
  ] as const)
  test(`stops offering the handoff file once its folder ${what}, with no toast`, { options: { handoff_file: "docs/handoffs/*.md" } }, async ($, on) => {
    const listed: Record<string, readonly string[] | string> = { "/work/docs/handoffs": ["next.md"] };
    const offer = await handoffOffer($, on, listed);
    expect(await offer.poll()).toBe(true);
    if (gone === undefined) delete listed["/work/docs/handoffs"];
    else listed["/work/docs/handoffs"] = gone;
    expect(await offer.poll()).toBe(false);
    expect(offer.toasts).toEqual([]);
    await offer.ui.unmount();
  });

  for (const [title, tokens, offered, options, agents] of [
    ["offers a compaction once 90% of the smart zone is used", 190_000, true, {}, idle],
    ["offers one past the smart zone too", 250_000, true, {}, idle],
    ["words just past the smart zone as just into the dumb zone", 220_000, true, {}, idle],
    ["words twice the smart zone as well into the dumb zone", 400_000, true, {}, idle],
    ["words 2.5 times the smart zone as deep into the dumb zone", 500_000, true, {}, idle],
    ["words 3.5 times the smart zone as very deep into the dumb zone", 700_000, true, {}, idle],
    ["offers none below 90% of the smart zone", 170_000, false, {}, idle],
    ["sizes the offer by the smart_zone_tokens option", 95_000, true, { smart_zone_tokens: 100_000 }, idle],
    ["offers none when the person turned compact_hint off", 190_000, false, { compact_hint: false }, idle],
    ["offers none with the smart zone off", 190_000, false, { smart_zone: false }, idle],
    ["offers one while a subagent is at work: the command queues until the session is idle", 190_000, true, {}, working],
  ] as const)
  test(title, { options }, async ($, on) => {
    stubHint(on, START);
    const ran: string[] = [];
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    agentsOn(on, () => agents);
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      return { value: { code: 0, signal: null } };
    });
    on("command.run", (_$, e) => {
      ran.push(e.command);
      return { text: "" };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    const button = (await ui.findAll({ type: "Button", key: "compact" }))[0];
    if (!offered) {
      expect(button).toBeUndefined();
      return ui.unmount();
    }
    expect(button).toBeDefined();
    expect((await ui.findAll({ type: "Link" })).some((l) => l.props.href === "https://www.aihero.dev/ai-coding-dictionary/smart-zone")).toBe(true);
    expect(await ui.find({ type: "Text", text: tokens >= 200_000 ? /^ You're out of the $/ : /^ You're nearly out of the $/ })).toBeDefined();
    expect((await ui.find({ type: "Text", text: /^▌ .* Compact ▐$/ }))?.props).toMatchObject({ color: "#c7d2fe", backgroundColor: "#4f46e5" });
    const depth = new Map([[220_000, "just into"], [250_000, "just into"], [400_000, "well into"], [500_000, "deep into"], [700_000, "very deep into"]]).get(tokens);
    if (depth) expect(await ui.find({ type: "Text", text: `. Same model, ${depth} the dumb zone now. ` })).toBeDefined();
    await ui.press({ key: "compact" });
    expect(ran).toEqual(["compact"]);
    await ui.unmount();
    // A draft in the prompt keeps the line, and its cross hides it.
    const drafting = await mountHint($, true);
    expect((await drafting.findAll({ type: "Button", key: "compact" }))[0]).toBeDefined();
    await drafting.press({ key: "dismiss" });
    expect((await drafting.findAll({ type: "Button", key: "compact" }))[0]).toBeUndefined();
    await drafting.unmount();
  });

  // A compaction runs as a /compact, the person's or the mod's own, or as Claude Code's own, said by the main spinner.
  // Each start returns how it ends without compacting.
  const COMPACT = { command: "compact", args: "", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 80 } } as const;
  const SPINNER = { word: "Sauteing", message: "Compacting conversation", suffix: "\u2026", mode: "requesting" } as const;
  // A session nearly out of its smart zone, its compaction offer drawn; `offer` finds the offer's button.
  const offered = async ($: Engine, on: On) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 190_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    agentsOn(on, () => idle);
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      return { value: { code: 0, signal: null } };
    });
    on("ui.render", { component: "Spinner" }, ($, e) => $.ui.resolve(e).Text({ children: e.props.message ?? e.props.word }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const offer = async () => (await ui.findAll({ type: "Button", key: "compact" }))[0];
    await caughtUp(on, ui);
    expect(await offer()).toBeDefined();
    return { ui, offer };
  };
  // The /compact beneath the mod, held until the test ends it.
  type Held = { finish: (r: CommandRunResult) => void; fail: (e: Error) => void };
  for (const [title, start] of [
    ["a /compact that ends", ($: Engine, held: () => Held) => {
      const running = $.command.run(COMPACT);
      return () => (held().finish({ text: "" }), running);
    }],
    ["a /compact that rejects", ($: Engine, held: () => Held) => {
      const running = $.command.run(COMPACT).catch(() => undefined);
      return () => (held().fail(new Error("cancelled")), running);
    }],
    ["Claude Code's own, through the main spinner", async ($: Engine) => {
      const spinner = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Spinner", requestId: "main", props: SPINNER });
      return () => spinner.redraw({ ...SPINNER, message: null });
    }],
  ] as const)
  test(`hides the compaction offer while one runs, and draws it again when it ends without compacting: ${title}`, async ($, on) => {
    let held: Held | undefined;
    on("command.run", () => new Promise<CommandRunResult>((finish, fail) => (held = { finish, fail })));
    const { ui, offer } = await offered($, on);
    const end = await start($, () => must(held, "the held /compact"));
    await caughtUp(on, ui);
    expect(await offer()).toBeUndefined();
    await end();
    await caughtUp(on, ui);
    expect(await offer()).toBeDefined();
    await ui.unmount();
  });

  // The spinner says other things while a /compact runs (`Running PreCompact hooks…`): it clears only what it set.
  test("keeps the compaction offer hidden through a /compact while the spinner says something else", async ($, on) => {
    let held: Held | undefined;
    on("command.run", () => new Promise<CommandRunResult>((finish, fail) => (held = { finish, fail })));
    const { ui, offer } = await offered($, on);
    const running = $.command.run(COMPACT);
    const spinner = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Spinner", requestId: "main", props: { ...SPINNER, message: "Running PreCompact hooks\u2026" } });
    await caughtUp(on, ui);
    expect(await offer()).toBeUndefined();
    must(held, "the held /compact").finish({ text: "" });
    await running;
    await caughtUp(on, ui);
    expect(await offer()).toBeDefined();
    await spinner.unmount();
    await ui.unmount();
  });

  test("keeps the compaction offer while a subagent's spinner says it compacts", async ($, on) => {
    const { ui, offer } = await offered($, on);
    const spinner = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Spinner", requestId: "agent-1", props: SPINNER });
    await caughtUp(on, ui);
    expect(await offer()).toBeDefined();
    await spinner.unmount();
    await ui.unmount();
  });

  // Half a minute, not ten: the clock fires every 100 ms frame on its way, and ten minutes of frames ran 3 to 4 s
  // of a test's 5.
  for (const [title, options, seconds, shown] of [
    ["keeps a dismissed compaction line hidden for the rest of the session", {}, 33, false],
    ["brings a dismissed compaction line back after dismiss_minutes", { dismiss_minutes: 0.5 }, 33, true],
    ["keeps it hidden within dismiss_minutes", { dismiss_minutes: 0.5 }, 27, false],
  ] as const)
  test(title, { options }, async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 190_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    agentsOn(on, () => idle);
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      return { value: { code: 0, signal: null } };
    });
    on("prompt.submit", (_$, e) => ({ text: e.text }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect((await ui.findAll({ type: "Button", key: "compact" }))[0]).toBeDefined();
    await ui.press({ key: "dismiss" });
    expect((await ui.findAll({ type: "Button", key: "compact" }))[0]).toBeUndefined();
    // A prompt of the person's does not bring it back.
    await typeAtComposer($, "go on");
    await clock.advance(seconds * 1_000);
    await ui.unmount();
    const again = await mountHint($);
    expect(((await again.findAll({ type: "Button", key: "compact" }))[0] !== undefined)).toBe(shown);
    await again.unmount();
  });

  // The commands a session at `tokens` of context runs: none before the person's first prompt, then what the polls after one run.
  const compactionRuns = async ($: Engine, on: On, tokens: number, agents: AgentInfo[], rateLimits: SessionRateLimit[] = [], credits?: StatusCredits): Promise<string[]> => {
    stubHint(on, START);
    const clock = clockOn(on);
    const ran: string[] = [];
    if (credits) lookupSays(on, credits);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens, window: 1_000_000 }, rateLimits } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    agentsOn(on, () => agents);
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      return { value: { code: 0, signal: null } };
    });
    on("command.run", (_$, e) => {
      ran.push(e.command);
      return { text: "" };
    });
    on("prompt.submit", (_$, e) => ({ text: e.text }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const polls = async (n: number) => {
      for (let i = 0; i < n; i++) await clock.advance(2_000);
    };
    // No prompt of the person's since the mod loaded: nothing runs.
    await polls(2);
    expect(ran).toEqual([]);
    // A prompt typed at the composer: one compaction, and the polls after it do not run another.
    await typeAtComposer($, "hi");
    await polls(3);
    await ui.unmount();
    return ran;
  };

  for (const [title, tokens, runs, options, agents] of [
    ["compacts once while idle when 90% of the smart zone is used", 190_000, ["compact"], { auto_compact: true }, idle],
    ["compacts nothing below 90% of the smart zone", 170_000, [], { auto_compact: true }, idle],
    ["compacts nothing with auto_compact off", 190_000, [], {}, idle],
    ["compacts nothing with the smart zone off", 190_000, [], { auto_compact: true, smart_zone: false }, idle],
    ["compacts nothing while a subagent is at work", 190_000, [], { auto_compact: true }, working],
  ] as const)
  test(title, { options }, async ($, on) => {
    expect(await compactionRuns($, on, tokens, agents)).toEqual(runs);
  });

  test("runs the handoff skill once before the cache goes cold, while idle and after a prompt of the person's own", async ($, on) => {
    expect(await handoffRuns($, on)).toEqual(["cockpit:handoff"]);
  });

  test("runs the skill handoff_skill names, with an argument asking the document to say that skill wrote it", { options: { handoff_skill: "mattpocock-skills:handoff" } }, async ($, on) => {
    expect(await handoffRuns($, on)).toEqual(["mattpocock-skills:handoff Note in the document that mattpocock-skills:handoff wrote it."]);
  });

  for (const handoff_skill of ["handoff; rm -rf /", "a:b:c", "", "  "])
  test(`runs cockpit:handoff for a handoff_skill of ${JSON.stringify(handoff_skill)}, and says once per load that it was ignored`, { options: { handoff_skill } }, async ($, on) => {
    const toasts: string[] = [];
    expect(await handoffRuns($, on, { toasts })).toEqual(["cockpit:handoff"]);
    // A /clear starts the session over within the same load of the module.
    await $.command.run({ command: "clear", args: "", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 80 } });
    // The readings the /clear starts finish inside the test.
    await clockOn(on).settle();
    expect(toasts).toEqual(["cockpit: the handoff_skill option is not a skill name such as plugin:skill, so it was ignored and the handoff runs cockpit:handoff."]);
  });

  test("runs the handoff 10 minutes before the cache goes cold while Claude Code's idleCompaction is on", async ($, on) => {
    // 8 minutes left: outside the 5-minute lead, inside the 10-minute one.
    expect(await handoffRuns($, on, { ago: 52 })).toEqual(["cockpit:handoff"]);
  });

  test("waits for the last 5 minutes when idleCompaction is false in settings: none yet at 8 minutes left", async ($, on) => {
    expect(await handoffRuns($, on, { ago: 52, settings: { idleCompaction: false } })).toEqual([]);
  });

  test("runs the handoff at 3 minutes left when idleCompaction is false in settings", async ($, on) => {
    expect(await handoffRuns($, on, { settings: { idleCompaction: false } })).toEqual(["cockpit:handoff"]);
  });

  // The cache clock is the engine's: 7 minutes past START, which times the transcript, a write 52 minutes before START has 1 left.
  test("times the cache by the engine's clock: the handoff runs once that clock leaves less than the lead", async ($, on) => {
    clockOn(on, START + 7 * 60_000);
    expect(await handoffRuns($, on, { ago: 52, settings: { idleCompaction: false } })).toEqual(["cockpit:handoff"]);
  });

  test("runs the handoff for a prompt typed before the module loaded again", async ($, on) => {
    expect(await handoffRuns($, on, { reloaded: true })).toEqual(["cockpit:handoff"]);
  });

  test("runs no handoff when the person turned auto_handoff off", { options: { auto_handoff: false } }, async ($, on) => {
    expect(await handoffRuns($, on)).toEqual([]);
  });

  // The automatic handoff runs as handoffRuns has it, its file in the project's root written at `writtenAt` and read back
  // by fs.stat as written at `statAt`; then the person types the `typed` prompts. The rm commands the mod ran.
  // With `endsEmpty`, the handoff's turn ends with nothing listed, and the file shows up only after it, written then.
  async function promptsAfterHandoff($: Engine, on: On, { writtenAt = START + 60_000, statAt = writtenAt, typed = ["go on"], toasts = [], endsEmpty = false }: { writtenAt?: number; statAt?: number; typed?: string[]; toasts?: string[]; endsEmpty?: boolean } = {}): Promise<string[][]> {
    const removed: string[][] = [];
    let listed = !endsEmpty;
    let mtimeMs = writtenAt;
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    on("session.root", () => ({ value: "/work" }));
    // Once deleted, the file is gone from the listing: a later handoff that writes none finds nothing to take for its own.
    on("fs.list", (_$, e, next) => (e.path === "/work" ? { value: removed.length > 0 || !listed ? [] : [{ name: "HANDOFF-2026-10-27-1201.md", kind: "file" as const, size: 40_000, mtimeMs, isLink: false }] } : next(e)));
    const stats = { "/work/HANDOFF-2026-10-27-1201.md": gitFile(statAt, 40_000) };
    statsOn(on, stats);
    on("process.run", (_$, e, next) => {
      if (e.argv[0] !== "rm") return next(e);
      removed.push([...e.argv]);
      return { value: { exitCode: 0, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });
    await handoffRuns($, on, { toasts });
    if (endsEmpty) {
      await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000 });
      await clockOn(on).settle();
      listed = true;
      mtimeMs = clockOn(on).now();
      stats["/work/HANDOFF-2026-10-27-1201.md"] = gitFile(mtimeMs, 40_000);
      await clockOn(on).advance(2_000);
    }
    for (const text of typed) {
      // The engine stamps a slash command's line with its command, as the kit takes origin: by hand here.
      if (text.startsWith("/")) await $.prompt.submit({ text, wait: false, origin: { kind: "composer" }, command: { name: text.slice(1), args: "" } });
      else await typeAtComposer($, text);
      await clockOn(on).advance(2_000);
    }
    await clockOn(on).settle();
    return removed;
  }

  test("deletes the automatic handoff's file once at the next prompt typed, and says so", async ($, on) => {
    const toasts: string[] = [];
    expect(await promptsAfterHandoff($, on, { typed: ["go on", "go on"], toasts })).toEqual([["rm", "-f", "--", "/work/HANDOFF-2026-10-27-1201.md"]]);
    expect(toasts).toEqual(["cockpit: deleted the handoff file /work/HANDOFF-2026-10-27-1201.md, since the conversation went on past it."]);
  });

  test("leaves a handoff file written before the automatic handoff started", async ($, on) => {
    expect(await promptsAfterHandoff($, on, { writtenAt: START - 60_000 })).toEqual([]);
  });

  test("leaves the automatic handoff's file once it was written again since", async ($, on) => {
    expect(await promptsAfterHandoff($, on, { statAt: START + 120_000 })).toEqual([]);
  });

  test("leaves a file written after the automatic handoff's turn ended without one, a handoff of the person's own say", async ($, on) => {
    expect(await promptsAfterHandoff($, on, { endsEmpty: true, typed: ["go on", "go on"] })).toEqual([]);
  });

  test("deletes no handoff file at a slash command typed after the automatic handoff, /clear say", async ($, on) => {
    expect(await promptsAfterHandoff($, on, { typed: ["/clear"] })).toEqual([]);
  });

  test("deletes no handoff file with auto_handoff off", { options: { auto_handoff: false } }, async ($, on) => {
    expect(await promptsAfterHandoff($, on)).toEqual([]);
  });

  test("sends no ping at keep_warm_pings 0, the default: the handoff alone runs", async ($, on) => {
    expect(await handoffRuns($, on, { after: 14 })).toEqual(["cockpit:handoff"]);
  });

  test("pings an hour's cache as often as keep_warm_pings allows, then runs the handoff", { options: { keep_warm_pings: 2 } }, async ($, on) => {
    expect(await handoffRuns($, on, { after: 14 })).toEqual(["ping", "ping", "cockpit:handoff"]);
  });

  test("pings a five-minute cache a minute before it expires, and runs the handoff after the last ping", { options: { keep_warm_pings: 2 } }, async ($, on) => {
    expect(await handoffRuns($, on, { ttl: "5m-late", after: 14 })).toEqual(["ping", "ping", "cockpit:handoff"]);
  });

  test("pings a five-minute cache no earlier than a minute before it expires", { options: { keep_warm_pings: 2 } }, async ($, on) => {
    expect(await handoffRuns($, on, { ttl: "5m", after: 14 })).toEqual([]);
  });

  test("sends no ping and no handoff after it while a subagent is at work", { options: { keep_warm_pings: 2 } }, async ($, on) => {
    expect(await handoffRuns($, on, { after: 14, agents: [subagent("running")] })).toEqual([]);
  });

  test("sends no ping at 98% of the 5h window", { options: { keep_warm_pings: 2 } }, async ($, on) => {
    expect(await handoffRuns($, on, { after: 14, rateLimits: [{ kind: "five_hour", percentUsed: 98 }] })).toEqual([]);
  });

  test("runs no handoff on a five-minute cache", async ($, on) => {
    expect(await handoffRuns($, on, { ttl: "5m" })).toEqual([]);
  });

  test("runs the handoff on a five-minute-labelled cache that was read back after ten idle minutes", async ($, on) => {
    expect(await handoffRuns($, on, { ttl: "5m-held" })).toEqual(["cockpit:handoff"]);
  });

  test("runs no handoff at 98% of the 5h window", async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [{ kind: "five_hour", percentUsed: 98 }] })).toEqual([]);
  });

  test("runs no handoff with the 7d window used up", async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [{ kind: "seven_day", percentUsed: 100 }] })).toEqual([]);
  });

  // The engine's clock runs 2 minutes past START, which times the transcript: a 5h refused until a minute past START has
  // reset by it, and the write 57 minutes before START has a minute left.
  test("runs the handoff once the engine's clock passes the reset of a refused window", async ($, on) => {
    clockOn(on, START + 2 * 60_000);
    on("state.get", { plugin: "cockpit", key: "rejected" }, () => ({ value: { value: { five_hour: START + 60_000 }, version: 1 } }));
    expect(await handoffRuns($, on)).toEqual(["cockpit:handoff"]);
  });

  test("runs no handoff while a subagent is at work", async ($, on) => {
    expect(await handoffRuns($, on, { agents: [subagent("running")] })).toEqual([]);
  });

  test("traces the gate that holds the handoff while its window is open, once, and the start when none does", async ($, on) => {
    const blocked: string[] = [];
    expect(await handoffRuns($, on, { agents: [subagent("running")], trace: blocked })).toEqual([]);
    expect(blocked.map((l) => l.slice(9))).toEqual(["cache window open, no handoff: no prompt of yours in this session", "cache window open, no handoff: a subagent is at work: Explore running"]);
  });

  test("traces the start of a handoff", async ($, on) => {
    const started: string[] = [];
    await handoffRuns($, on, { trace: started });
    // The polls after it find the handoff already run, and say so.
    const lines = started.map((l) => l.slice(9));
    expect(lines[0]).toBe("cache window open, no handoff: no prompt of yours in this session");
    expect(lines[1]).toMatch(/^\d+ s of cache left, cockpit:handoff started$/);
    expect(lines[2]).toBe("cache window open, no handoff: a handoff already ran since your last prompt");
  });

  test("names the skill handoff_skill names in the trace's line when the handoff starts", { options: { handoff_skill: "mattpocock-skills:handoff" } }, async ($, on) => {
    const lines: string[] = [];
    // A write 186 s short of the hour before START; the handoff starts at the third poll, 6 s past START, with 180 s left.
    await handoffRuns($, on, { trace: lines, ago: 56.9 });
    expect(lines.map((l) => l.slice(9))[1]).toBe("180 s of cache left, mattpocock-skills:handoff started");
  });

  // The engine's clock runs 2 minutes past START, which times the transcript, and moves only by the polls' 2 s, so each
  // line is stamped with one of the poll times by it, as HH:MM:SS local.
  test("stamps the handoff trace with the engine's clock", async ($, on) => {
    const start = START + 2 * 60_000;
    clockOn(on, start);
    const lines: string[] = [];
    await handoffRuns($, on, { trace: lines });
    const pad = (n: number) => String(n).padStart(2, "0");
    const polls = Array.from({ length: 10 }, (_, k) => new Date(start + 2_000 * (k + 1))).map((at) => `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(polls).toContain(line.slice(0, 8));
  });

  test("runs the handoff while a subagent only waits, held on a plan's approval or on work listed on its own", async ($, on) => {
    expect(await handoffRuns($, on, { agents: [subagent("waiting")] })).toEqual(["cockpit:handoff"]);
  });

  test("runs the handoff at 90% of the 5h window on Opus", async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [{ kind: "five_hour", percentUsed: 90 }] })).toEqual(["cockpit:handoff"]);
  });

  test("runs no handoff at 90% of the 5h window on Fable", async ($, on) => {
    expect(await handoffRuns($, on, { model: "claude-fable-5-1", rateLimits: [{ kind: "five_hour", percentUsed: 90 }] })).toEqual([]);
  });

  test("times no cache across a compaction: the summary shares no prefix with what was cached", async ($, on) => {
    stubHint(on, START);
    const usage = { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } };
    const ago = (minutes: number) => new Date(START - minutes * 60_000).toISOString();
    const transcript = [
      JSON.stringify({ type: "assistant", requestId: "r1", timestamp: ago(10), message: { model: "claude-opus-5-5", usage } }),
      JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: ago(5) }),
    ].join("\n");
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      yield { stream: "stdout", text: transcript };
      return { value: { code: 0, signal: null } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect(await ui.findAll({ type: "Box", key: "tokens" })).toHaveLength(1);
    expect(await ui.findAll({ type: "Box", key: "cache" })).toHaveLength(0);
    await ui.unmount();
  });

  // A request of 100,000 prompt tokens that read `pct` percent of them from the cache and wrote the rest for an hour, made
  // `minute` minutes into the hour before START.
  const hitRow = (id: string, minute: number, pct: number, extra: object = {}) =>
    JSON.stringify({ type: "assistant", requestId: id, timestamp: new Date(START - (60 - minute) * 60_000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: Math.round(pct * 1_000), cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100_000 - Math.round(pct * 1_000) } } }, ...extra });
  const boundaryRow = (minute: number) => JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: new Date(START - (60 - minute) * 60_000).toISOString() });
  // The status row drawn once this session's token scan has read the transcript's lines.
  async function hitsDrawn($: Engine, on: On, lines: string[]) {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.id", () => ({ value: "sid-1" }));
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("http.fetch", () => ({ value: { status: 200, ok: true, headers: {}, text: md } }));
    on("process.spawn", async function* () {
      yield { stream: "stdout", text: lines.join("\n") };
      return { value: { code: 0, signal: null } };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    return ui;
  }
  // The cache_hits tag's parts, or another sparkline tag's by its key, each its text and its colour by name: spark, the
  // main tag's default, agent spark, the subagents' tag's, bust, blue, black, white, dim or none. A part on one of
  // those colours reads as its colour on that one, such as "black on spark".
  const HIT_COLOURS: Record<string, string> = { "#4ade80": "spark", "#60a5fa": "agent spark", "#ef4444": "bust", "#0000ff": "blue", "#000000": "black", "#ffffff": "white" };
  const hitsParts = async (ui: Mounted<"terminal", "PromptHint">, key = "cache_hits") =>
    must(await ui.find({ type: "Box", key }), `the ${key} tag`).children.map((part) => {
      const props = propsOf(part);
      const text = typeof part === "object" && part !== null && "children" in part && Array.isArray(part.children) ? part.children.join("") : String(part);
      const colour = props.dimColor === true ? "dim" : (HIT_COLOURS[String(props.color)] ?? "none");
      const on = HIT_COLOURS[String(props.backgroundColor)];
      return [text, on ? `${colour} on ${on}` : colour];
    });
  // The badge: the lowest drawn rate, rounded down, with a space each side, black on the main tag's default spark colour
  // unless one is given.
  const badge = (low: number, colours = "black on spark") => [` ${low} `, colours];

  test("draws each main request's hit rate once, its cache reads over its input, reads and writes of either lifetime, and no request without a prompt", async ($, on) => {
    const usage = (inp: number, out: number, read: number, w5: number, w1: number) => ({ input_tokens: inp, output_tokens: out, cache_read_input_tokens: read, cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 } });
    const row = (id: string, minute: number, u: object) => JSON.stringify({ type: "assistant", requestId: id, timestamp: new Date(START - (60 - minute) * 60_000).toISOString(), message: { model: "claude-opus-5-5", usage: u } });
    // B writes its whole prompt: 0%. A reads 97,000 of 100,000, its 2,000 written half for 5 minutes, half for an hour:
    // 97%, in two lines. C only answered, with no prompt.
    const a = row("A", 2, usage(1_000, 10, 97_000, 1_000, 1_000));
    const ui = await hitsDrawn($, on, [row("B", 1, usage(3, 10, 0, 0, 50_000)), a, a, row("C", 3, usage(0, 5, 0, 0, 0))]);
    // 97% is the one drawn rate of 50% or over, so it draws the highest glyph; B's 0% is the badge. B is the session's
    // first request, so no bust count.
    expect(await hitsParts(ui)).toEqual([badge(0), ...Array.from({ length: 10 }, () => [" ", "none"]), ["█", "bust"], ["█", "spark"]]);
    await ui.unmount();
  });

  test("draws no cache_hits tag before the main conversation's first request, and folds the gaps around it", { options: { layout: withStatus("model,gap-1,cache_hits,gap-2,tokens", "limit_7d,limit_5h,credits,context,turns,agents,cache") } }, async ($, on) => {
    const ui = await hitsDrawn($, on, [hitRow("s1", 1, 0, { agentId: "a1" }), hitRow("s2", 2, 99, { agentId: "a1" })]);
    expect(await ui.findAll({ type: "Box", key: "cache_hits" })).toHaveLength(0);
    expect(rowSpelled((await tagRows(ui))[0]).slice(0, 2)).toEqual(["Opus 5.5", "_2"]);
    await ui.unmount();
  });

  test("leaves a subagent's requests out of the cache_hits sparkline and its bust count", async ($, on) => {
    // The subagent's 5% would be a counted bust of the main conversation's, after its first request.
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 0), hitRow("s1", 2, 0, { agentId: "a1" }), hitRow("m2", 3, 99), hitRow("s2", 4, 5, { agentId: "a1" })]);
    expect(await hitsParts(ui)).toEqual([badge(0), ...Array.from({ length: 10 }, () => [" ", "none"]), ["█", "bust"], ["█", "spark"]]);
    await ui.unmount();
  });

  const blank = [" ", "none"];
  // The Sparkline cells over the drawn range scenarios: the range runs from the lowest to the highest drawn rate of 50% or
  // over, here 92% to 100%, a glyph a point; the badge is the lowest drawn rate, rounded down.
  for (const [title, options, rates, parts] of [
    ["spreads cache_hits requests at 92%, 93%, 96%, 99.5% and 100% over the drawn range of 92% to 100%", {}, [92, 93, 96, 99.5, 100], [badge(92), ...Array.from({ length: 7 }, () => blank), ["▁", "spark"], ["▂", "spark"], ["▅", "spark"], ["█", "spark"], ["█", "spark"]]],
    // A bust stays out of the range and draws its full cell red; the badge reads it, as the lowest drawn.
    ["keeps a cache_hits bust at 0% out of the drawn range of 92% to 100%, in a red full cell and the badge 0", {}, [92, 93, 96, 99.5, 100, 0], [badge(0), ...Array.from({ length: 6 }, () => blank), ["▁", "spark"], ["▂", "spark"], ["▅", "spark"], ["█", "spark"], ["█", "spark"], ["█", "bust"], [" 1↯", "bust"]]],
    // With no span to divide, each draws the highest glyph; the badge reads 100 as every drawn request read 100%.
    ["draws each of three cache_hits requests all the same at 100% as a full spark, under the badge 100", {}, [100, 100, 100], [badge(100), ...Array.from({ length: 9 }, () => blank), ["█", "spark"], ["█", "spark"], ["█", "spark"]]],
    // Over 99% to 100% each glyph is an eighth of a point: 99.5% is the fifth.
    ["draws near-perfect cache_hits requests at 99%, 99.5% and 100% apart, over the drawn range of 99% to 100%", {}, [99, 99.5, 100], [badge(99), ...Array.from({ length: 9 }, () => blank), ["▁", "spark"], ["▅", "spark"], ["█", "spark"]]],
    // The session's first request draws by its hit rate and counts as no bust.
    ["draws a cache_hits bust at 11.4% as a red full cell, under the badge 11", {}, [11.4], [badge(11), ...Array.from({ length: 11 }, () => blank), ["█", "bust"]]],
    ["draws cache_hits requests at 3% and 0%, only busts, each as a red full cell, under the badge 0", {}, [3, 0], [badge(0), ...Array.from({ length: 10 }, () => blank), ["█", "bust"], ["█", "bust"], [" 1↯", "bust"]]],
    // The 60% left of the 3 cells stays out of the range and the badge.
    ["scales 3 cache_hits cells at cache_hits_length 3 over 99% to 100%, a request at 60% scrolled out of them", { cache_hits_length: 3 }, [60, 99, 99.5, 100], [badge(99), ["▁", "spark"], ["▅", "spark"], ["█", "spark"]]],
    ["draws the cache_hits badge 99, rounded down, while the lowest drawn request read 99.6%", {}, [100, 99.6], [badge(99), ...Array.from({ length: 10 }, () => blank), ["█", "spark"], ["▁", "spark"]]],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await hitsDrawn($, on, rates.map((rate, i) => hitRow(`r${i}`, i + 1, rate)));
      expect(await hitsParts(ui)).toEqual(parts);
      await ui.unmount();
    });
  // 20 requests: the first writes it all, uncounted, the second a counted bust, both left of the 12 cells. The 12 newest
  // read 96.5% to 100%, a span of 3.5 points, so each glyph is 0.4375 points: 98% is 1.5 points up, the fourth.
  test("draws the cache_hits badge 96, the lowest of the 12 drawn requests, and the bust count of a bust scrolled out of them", async ($, on) => {
    const newest = [96.5, 97, 97.5, 98, 98.5, 99, 99.5, 100, 100, 99.8, 99.2, 98.8];
    const rates = [0, 2, ...Array.from({ length: 6 }, () => 99), ...newest];
    const ui = await hitsDrawn($, on, rates.map((rate, i) => hitRow(`r${i}`, i + 1, rate)));
    expect(await hitsParts(ui)).toEqual([badge(96), ...[..."▁▂▃▄▅▆▇███▇▆"].map((glyph) => [glyph, "spark"]), [" 1↯", "bust"]]);
    await ui.unmount();
  });
  // Over 94% to 100% each glyph is 0.75 points: 95% the second, 97.5% the fifth, 99.4% and 100% the highest; 11.4% is a
  // bust, counted, as the session's first request is the 100% one, and the badge. Over 95% to 100%, 99.4% is 4.4 points
  // up, the highest.
  for (const [rates, low, sparks] of [
    [[100, 95, 97.5, 99.4, 94, 11.4], 11, [blank, blank, blank, blank, blank, blank, ["█", "spark"], ["▂", "spark"], ["▅", "spark"], ["█", "spark"], ["▁", "spark"], ["█", "bust"], [" 1↯", "bust"]]],
    [[99.4, 100, 95], 95, [...Array.from({ length: 9 }, () => blank), ["█", "spark"], ["█", "spark"], ["▁", "spark"]]],
  ] as const) {
    test(`draws cache_hits requests at ${rates.join("%, ")}% over the drawn range, after the badge of the lowest drawn rate, black on the spark colour`, async ($, on) => {
      const ui = await hitsDrawn($, on, rates.map((rate, i) => hitRow(`r${i}`, i + 1, rate)));
      expect(await hitsParts(ui)).toEqual([badge(low), ...sparks]);
      await ui.unmount();
    });
  }

  test("counts a cache_hits bust under 50% but for the session's first request and the first after each compaction, and keeps one that scrolled out", async ($, on) => {
    const fillers = Array.from({ length: 13 }, (_, i) => hitRow(`f${i}`, 4 + i, 99.9));
    const ui = await hitsDrawn($, on, [
      // The first request writes it all, uncounted; then a cold cache at 2%, counted, which the fillers scroll out.
      hitRow("m1", 1, 0),
      hitRow("m2", 2, 99),
      hitRow("m3", 3, 2),
      ...fillers,
      // After the first compaction a subagent's request comes first and changes nothing: the main conversation's 3%
      // is uncounted, its 4% counted. Two compactions in a row, then 5%, uncounted.
      boundaryRow(17),
      hitRow("s1", 18, 0, { agentId: "a1" }),
      hitRow("m19", 19, 3),
      hitRow("m20", 20, 4),
      boundaryRow(21),
      boundaryRow(22),
      hitRow("m23", 23, 5),
      hitRow("m24", 24, 99),
    ]);
    // The 12 cells hold 8 fillers at 99.9%, the 3%, 4% and 5% and the 99%: the range 99% to 99.9%, the badge 3.
    const spark = ["█", "spark"];
    expect(await hitsParts(ui)).toEqual([badge(3), ...Array.from({ length: 8 }, () => spark), ["█", "bust"], ["█", "bust"], ["█", "bust"], ["▁", "spark"], [" 2↯", "bust"]]);
    await ui.unmount();
  });

  // Five requests, the newest 94%, each length's range over its own cells: in 3, 97.5% is 3.5 of 5.4 points up, the sixth
  // glyph; in 2, 99.4% the highest and 94% the lowest; in 1, 94% alone the highest.
  const FIVE = [100, 95, 97.5, 99.4, 94].map((rate, i) => hitRow(`r${i}`, i + 1, rate));
  for (const [title, length, cells] of [
    ["draws the newest 3 cache_hits requests at cache_hits_length 3", 3, [["▆", "spark"], ["█", "spark"], ["▁", "spark"]]],
    ["draws 1 cache_hits cell at cache_hits_length 0, the shortest it gets", 0, [["█", "spark"]]],
    ["draws 2 cache_hits cells at cache_hits_length 2.7, a fraction rounded down", 2.7, [["█", "spark"], ["▁", "spark"]]],
  ] as const)
    test(title, { options: { cache_hits_length: length } }, async ($, on) => {
      const ui = await hitsDrawn($, on, FIVE);
      expect(await hitsParts(ui)).toEqual([badge(94), ...cells]);
      await ui.unmount();
    });

  const blanks = (n: number) => Array.from({ length: n }, () => [" ", "none"]);
  // A floor option left in the settings from before reaches the mod and changes nothing: each tag badges the lowest drawn
  // rate, 97%, and scales its sparks over 97% to 100%, where 98.5% is the fifth glyph.
  for (const [title, options, key, rows, parts] of [
    ["draws the cache_hits badge 97 and scales its sparks over 97% to 100% while cache_hits_floor 90 is left in the settings", { cache_hits_floor: 90 }, "cache_hits", [hitRow("m1", 1, 97), hitRow("m2", 2, 98.5), hitRow("m3", 3, 100)], [badge(97), ...blanks(9), ["▁", "spark"], ["▅", "spark"], ["█", "spark"]]],
    ["draws the agent_cache_hits badge 97 and scales its sparks over 97% to 100% while agent_cache_hits_floor 90 is left in the settings", { agent_cache_hits_floor: 90 }, "agent_cache_hits", [hitRow("s1", 1, 97, { agentId: "a1" }), hitRow("s2", 2, 98.5, { agentId: "a1" }), hitRow("s3", 3, 100, { agentId: "a1" })], [["\uf0e7 ", "none"], badge(97, "black on agent spark"), ...blanks(9), ["▁", "agent spark"], ["▅", "agent spark"], ["█", "agent spark"]]],
    ["draws the merged cache_hits badge 97 and scales its sparks over 97% to 100% while merged_cache_hits_floor 90 is left in the settings", { merge_cache_hits: true, merged_cache_hits_floor: 90, cache_hits_floor: 90 }, "cache_hits", [hitRow("m1", 1, 97), hitRow("s1", 2, 98.5, { agentId: "a1" }), hitRow("m3", 3, 100)], [badge(97), ...blanks(9), ["▁", "spark"], ["▅", "agent spark"], ["█", "spark"]]],
  ] as const)
    test(title, { options }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, [...rows]);
      expect(await hitsParts(ui, key)).toEqual(parts);
      await ui.unmount();
    });

  // The tag's colours are its own and no gradient's ends, so the gradients option leaves them as they are.
  for (const gradients of [true, false])
    test(`draws a cache_hits bust and the bust count in hits.bust set blue, the sparks in their default, with gradients ${gradients ? "on" : "off"}`, { options: { gradients, colors: "hits.bust=#0000ff" } }, async ($, on) => {
      const ui = await hitsDrawn($, on, [100, 94, 2].map((rate, i) => hitRow(`r${i}`, i + 1, rate)));
      expect(await hitsParts(ui)).toEqual([badge(2), ...blanks(9), ["█", "spark"], ["▁", "spark"], ["█", "blue"], [" 1↯", "blue"]]);
      await ui.unmount();
    });

  // A low colour saved before the sparks followed the drawn requests colours nothing: no part of either tag, or of the
  // merged one, draws in it.
  for (const [title, options, key, rows, parts] of [
    ["draws no cache_hits part in a hits.low left set blue in the colors option", { colors: "hits.low=#0000ff" }, "cache_hits", [hitRow("m1", 1, 100), hitRow("m2", 2, 94), hitRow("m3", 3, 2)], [badge(2), ...blanks(9), ["█", "spark"], ["▁", "spark"], ["█", "bust"], [" 1↯", "bust"]]],
    ["draws no agent_cache_hits part in an agent_hits.low left set blue in the colors option", { colors: "agent_hits.low=#0000ff" }, "agent_cache_hits", [hitRow("s1", 1, 100, { agentId: "a1" }), hitRow("s2", 2, 94, { agentId: "a1" })], [["\uf0e7 ", "none"], badge(94, "black on agent spark"), ...blanks(10), ["█", "agent spark"], ["▁", "agent spark"]]],
    ["draws no merged cache_hits part in a hits.low or agent_hits.low left set blue in the colors option", { merge_cache_hits: true, colors: "hits.low=#0000ff,agent_hits.low=#0000ff" }, "cache_hits", [hitRow("m1", 1, 100), hitRow("s1", 2, 94, { agentId: "a1" })], [badge(94), ...blanks(10), ["█", "spark"], ["▁", "agent spark"]]],
  ] as const)
    test(title, { options }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, [...rows]);
      expect(await hitsParts(ui, key)).toEqual(parts);
      await ui.unmount();
    });

  // A spark colour the person set recolours the badge with the sparks, white on blue as black would not read on it, and
  // the merged tag's too, as its badge takes the main tag's spark colour.
  for (const [title, options] of [
    ["draws the cache_hits badge white on hits.spark set blue", { colors: "hits.spark=#0000ff" }],
    ["draws the merged cache_hits badge white on hits.spark set blue", { colors: "hits.spark=#0000ff", merge_cache_hits: true }],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await hitsDrawn($, on, [hitRow("r0", 1, 100)]);
      expect(await hitsParts(ui)).toEqual([badge(100, "white on blue"), ...blanks(11), ["█", "blue"]]);
      await ui.unmount();
    });

  // A hitRow made at a local time, so an explanation names it as the person's clock reads it.
  const hitAt = (id: string, at: Date, pct: number, extra: object = {}) => hitRow(id, 0, pct, { timestamp: at.toISOString(), ...extra });
  // The session's first request writes it all and counts as no bust.
  const firstHit = () => hitAt("first", localAt(0, 15), 0);
  // The first request's 0% is drawn but stays out of the range, which runs over the drawn requests of 50% or over.
  for (const [title, rows, text] of [
    ["explains cache_hits with no bust: the last request's hit rate, none counted, and the drawn range of 97.2% to 100.0%", () => [firstHit(), hitAt("m2", localAt(0, 15, 10), 97.2), hitAt("m3", localAt(0, 15, 15), 100), hitAt("last", localAt(0, 15, 20), 99.6)], "Cache hits: the last request read 99.6% of its prompt from the cache. No busts this session. Sparks run from 97.2% to 100.0%, red under 50%."],
    // The range rounds as the newest rate does: 99.95% reads 99.9%, never up to 100.0% short of a whole prompt read.
    ["explains cache_hits with the drawn range of 99.95% to 100% as from 99.9% to 100.0%", () => [firstHit(), hitAt("m2", localAt(0, 15, 10), 99.95), hitAt("last", localAt(0, 15, 20), 100)], "Cache hits: the last request read 100.0% of its prompt from the cache. No busts this session. Sparks run from 99.9% to 100.0%, red under 50%."],
    // Two counted busts, Opus 5.5's 2% and 3%, wrote 98,000 and 97,000 tokens for an hour at $8/MTok: $0.784 and $0.776.
    ["explains cache_hits with only busts drawn as every request drawn under 50%, in red, in place of the range", () => [firstHit(), hitAt("b1", localAt(0, 15, 10), 2), hitAt("last", localAt(0, 15, 14), 3)], "Cache hits: the last request read 3.0% of its prompt from the cache. 2 busts this session, the last at 3:14 PM, wrote the cache again for $1.56. Every request drawn read under 50%, in red."],
  ] as const)
    test(title, async ($, on) => {
      const ui = await hitsDrawn($, on, rows());
      expect(await explanationOf(ui, "cache_hits")).toBe(text);
      await ui.unmount();
    });

  // Busts priced by their cache writes alone, at an hour's rate: Opus 5.5's 2% wrote 98,000 tokens at $8/MTok, $0.784.
  // The Haiku 5.5 bust read 40,000 and wrote 80,000: its prompt of 120,000 takes the over-100,000 tier, $1/MTok, $0.08,
  // where its writes alone would take $0.20/MTok.
  const haikuBust = (id: string, at: Date, model = "claude-haiku-5-5") =>
    hitAt(id, at, 0, { message: { model, usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 40_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 80_000 } } } });
  const yesterday = localAt(-1, 15, 14);
  // Rounded to the minute, a bust this late the day before would read today's 12 AM.
  const lastMinute = localAt(-1, 23, 59, 40);
  for (const [title, rows, busts] of [
    ["explains 2 priced cache_hits busts: the count, the latest's local time and their writes' cost added up", () => [firstHit(), hitAt("b1", localAt(0, 15, 10), 2), haikuBust("b2", localAt(0, 15, 14))], () => "2 busts this session, the last at 3:14 PM, wrote the cache again for $0.86."],
    ["explains 1 priced cache_hits bust in the singular", () => [firstHit(), hitAt("b1", localAt(0, 15, 14), 2)], () => "1 bust this session, at 3:14 PM, wrote the cache again for $0.78."],
    ["explains a cache_hits bust on an earlier day by its date and local time", () => [hitAt("first", localAt(-1, 15), 0), hitAt("b1", yesterday, 2)], () => `1 bust this session, at ${MONTHS[yesterday.getMonth()]} ${yesterday.getDate()} 3:14 PM, wrote the cache again for $0.78.`],
    // A bust is past, so its time is cut to its minute, never rounded up past the clock.
    ["explains a cache_hits bust at 3:14:40 PM, off a whole minute, as 3:14 PM", () => [firstHit(), hitAt("b1", localAt(0, 15, 14, 40), 2)], () => "1 bust this session, at 3:14 PM, wrote the cache again for $0.78."],
    ["explains a cache_hits bust at 23:59:40 the day before, off a whole minute, by that day's date and 11:59 PM", () => [hitAt("first", localAt(-1, 15), 0), hitAt("b1", lastMinute, 2)], () => `1 bust this session, at ${MONTHS[lastMinute.getMonth()]} ${lastMinute.getDate()} 11:59 PM, wrote the cache again for $0.78.`],
  ] as const)
    test(title, async ($, on) => {
      // Every other request drawn is a bust, so the last request's 99.6% is the whole range.
      const ui = await hitsDrawn($, on, [...rows(), hitAt("last", localAt(0, 15, 20), 99.6)]);
      expect(await explanationOf(ui, "cache_hits")).toBe(`Cache hits: the last request read 99.6% of its prompt from the cache. ${busts()} Sparks run from 99.6% to 99.6%, red under 50%.`);
      await ui.unmount();
    });

  // The sparkline and the bust count are the tag's value, which stands on the grey while the explanation line can show
  // what hovering it explains; the badge is its label, as a limit's badge is, and stands on the spark colour.
  for (const [title, options, grey] of [
    ["draws the cache_hits sparkline and bust count on the grey while explain_row is on, the badge on the spark colour", {}, "#373a48"],
    ["draws no part of the cache_hits tag on the grey with explain_row off, the badge still on the spark colour", { explain_row: false }, undefined],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await hitsDrawn($, on, [100, 2].map((rate, i) => hitRow(`r${i}`, i + 1, rate)));
      const backgrounds = must(await ui.find({ type: "Box", key: "cache_hits" }), "the cache_hits tag").children.map((part) => propsOf(part).backgroundColor);
      expect(backgrounds).toEqual(["#4ade80", ...Array.from({ length: 12 }, () => grey), grey]);
      await ui.unmount();
    });

  // One decimal, and 100.0% only for a request that read its whole prompt from the cache.
  for (const [rate, shown] of [[99.96, "99.9"], [100, "100.0"]] as const)
    test(`explains a cache_hits request that read ${rate}% as ${shown}%`, async ($, on) => {
      const ui = await hitsDrawn($, on, [firstHit(), hitAt("last", localAt(0, 15, 20), rate)]);
      expect(await explanationOf(ui, "cache_hits")).toMatch(new RegExp(`^Cache hits: the last request read ${shown.replace(".", "\\.")}% of its prompt from the cache\\. `));
      await ui.unmount();
    });

  // One bust of two on a model the price table does not list leaves their cost unknown.
  test("explains unpriced cache_hits busts by their count and the latest's local time, with no cost", async ($, on) => {
    const ui = await hitsDrawn($, on, [firstHit(), hitAt("b1", localAt(0, 15, 10), 2), haikuBust("b2", localAt(0, 15, 14), "claude-nova-1"), hitAt("last", localAt(0, 15, 20), 99.6)]);
    expect(await explanationOf(ui, "cache_hits")).toBe("Cache hits: the last request read 99.6% of its prompt from the cache. 2 busts this session, the last at 3:14 PM. Sparks run from 99.6% to 99.6%, red under 50%.");
    await ui.unmount();
  });

  for (const [title, rows, shown] of [
    // The spec's busts: requests drawn from 97.2% to 100%, the newest at 99.6%, and two counted busts, at 10% and 15% the
    // last at 3:14 PM, that wrote 90,000 and 85,000 tokens for an hour at $8/MTok, $0.72 and $0.68.
    [
      "explains cache_hits in tiers down to the last request's rate, the busts and the latest's time, two of them priced",
      () => [firstHit(), hitAt("m2", localAt(0, 15, 5), 97.2), hitAt("b1", localAt(0, 15, 10), 10), hitAt("b2", localAt(0, 15, 14), 15), hitAt("m3", localAt(0, 15, 15), 100), hitAt("last", localAt(0, 15, 20), 99.6)],
      [
        "Cache hits: the last request read 99.6% of its prompt from the cache. 2 busts this session, the last at 3:14 PM, wrote the cache again for $1.40. Sparks run from 97.2% to 100.0%, red under 50%.",
        "Cache hits: last request 99.6%. 2 busts, the last at 3:14 PM, $1.40. Sparks 97.2% to 100.0%.",
        "Hits: last 99.6%, 2 busts, last 3:14 PM",
        "99.6% · 2 busts · 3:14 PM",
      ],
    ],
    [
      "explains cache_hits in tiers down to the last request's rate and no busts",
      () => [firstHit(), hitAt("m2", localAt(0, 15, 10), 97.2), hitAt("m3", localAt(0, 15, 15), 100), hitAt("last", localAt(0, 15, 20), 99.6)],
      [
        "Cache hits: the last request read 99.6% of its prompt from the cache. No busts this session. Sparks run from 97.2% to 100.0%, red under 50%.",
        "Cache hits: last request 99.6%. No busts. Sparks 97.2% to 100.0%.",
        "Hits: last 99.6%, no busts",
        "99.6% · no busts",
      ],
    ],
    [
      "explains cache_hits in tiers down to the last request's rate and one bust's time, in the singular",
      () => [firstHit(), hitAt("m2", localAt(0, 15, 5), 97.2), hitAt("b1", localAt(0, 15, 14), 10), hitAt("m3", localAt(0, 15, 15), 100), hitAt("last", localAt(0, 15, 20), 99.6)],
      [
        "Cache hits: the last request read 99.6% of its prompt from the cache. 1 bust this session, at 3:14 PM, wrote the cache again for $0.72. Sparks run from 97.2% to 100.0%, red under 50%.",
        "Cache hits: last request 99.6%. 1 bust, at 3:14 PM, $0.72. Sparks 97.2% to 100.0%.",
        "Hits: last 99.6%, 1 bust at 3:14 PM",
        "99.6% · 1 bust · 3:14 PM",
      ],
    ],
    // The bust at 3:14 PM on a model the price table does not list leaves the two busts' cost unknown.
    [
      "explains cache_hits in tiers down to the last request's rate, the busts and the latest's time, with no cost while a bust is unpriced",
      () => [firstHit(), hitAt("m2", localAt(0, 15, 5), 97.2), hitAt("b1", localAt(0, 15, 10), 10), haikuBust("b2", localAt(0, 15, 14), "claude-nova-1"), hitAt("m3", localAt(0, 15, 15), 100), hitAt("last", localAt(0, 15, 20), 99.6)],
      [
        "Cache hits: the last request read 99.6% of its prompt from the cache. 2 busts this session, the last at 3:14 PM. Sparks run from 97.2% to 100.0%, red under 50%.",
        "Cache hits: last request 99.6%. 2 busts, the last at 3:14 PM. Sparks 97.2% to 100.0%.",
        "Hits: last 99.6%, 2 busts, last 3:14 PM",
        "99.6% · 2 busts · 3:14 PM",
      ],
    ],
    // Only busts drawn, Opus 5.5's 2% and 3%, which wrote 98,000 and 97,000 tokens for an hour at $8/MTok: $0.784 and $0.776.
    [
      "explains cache_hits in tiers down to the last request's rate, the busts and the latest's time, every request drawn under 50%",
      () => [firstHit(), hitAt("b1", localAt(0, 15, 10), 2), hitAt("last", localAt(0, 15, 14), 3)],
      [
        "Cache hits: the last request read 3.0% of its prompt from the cache. 2 busts this session, the last at 3:14 PM, wrote the cache again for $1.56. Every request drawn read under 50%, in red.",
        "Cache hits: last request 3.0%. 2 busts, the last at 3:14 PM, $1.56. All drawn under 50%.",
        "Hits: last 3.0%, 2 busts, last 3:14 PM",
        "3.0% · 2 busts · 3:14 PM",
      ],
    ],
  ] as const)
    test(title, async ($, on) => {
      await (await hitsDrawn($, on, rows())).unmount();
      expect(await tiersShown($, on, "cache_hits")).toEqual(shown);
    });

  // With no bust, the full tier is 140 characters, the shorter 65: the window narrowing from 200 to 100 and then 60 columns
  // goes from the full tier to the shorter and then the short one, on the same one row.
  test("explains cache_hits in a shorter tier on one row as the window narrows from 200 to 60 columns", async ($, on) => {
    await (await hitsDrawn($, on, [firstHit(), hitAt("m2", localAt(0, 15, 10), 97.2), hitAt("m3", localAt(0, 15, 15), 100), hitAt("last", localAt(0, 15, 20), 99.6)])).unmount();
    const shown: string[] = [];
    for (const columns of [200, 100, 60]) {
      const ui = await mountHint($, false, columns);
      await caughtUp(on, ui);
      shown.push(await explanationOf(ui, "cache_hits"));
      await expectOneRow(ui);
      await ui.unmount();
    }
    expect(shown).toEqual([
      "Cache hits: the last request read 99.6% of its prompt from the cache. No busts this session. Sparks run from 97.2% to 100.0%, red under 50%.",
      "Cache hits: last request 99.6%. No busts. Sparks 97.2% to 100.0%.",
      "Hits: last 99.6%, no busts",
    ]);
  });

  // Past the default of 12 the scan keeps as many requests as the length sets, so every cell draws one.
  test("draws a request in each of 20 cache_hits cells at cache_hits_length 20 once 20 were made", { options: { cache_hits_length: 20 } }, async ($, on) => {
    const ui = await hitsDrawn($, on, Array.from({ length: 20 }, (_, i) => hitRow(`r${i}`, i + 1, 99.9)));
    expect(await hitsParts(ui)).toEqual([badge(99), ...Array.from({ length: 20 }, () => ["█", "spark"])]);
    await ui.unmount();
  });

  // The subagent mark, \uf0e7, and the space after it: the agent_cache_hits tag's first part.
  const MARK = ["\uf0e7 ", "none"];
  test("keeps each subagent's agent_cache_hits requests apart, draws each one's first by its hit rate uncounted, and counts only the subagents pending or running", async ($, on) => {
    // a1 and a2 run, a3 finished. Each one's first request writes it all; as one list a2's 0% after a1's would count.
    agentsOn(on, () => [subagent("running", "a1"), subagent("pending", "a2"), subagent("completed", "a3")]);
    const ui = await hitsDrawn($, on, [
      hitRow("m1", 1, 99),
      hitRow("x1", 2, 0, { agentId: "a3" }),
      hitRow("x2", 3, 2, { agentId: "a3" }),
      hitRow("s1", 4, 0, { agentId: "a1" }),
      hitRow("t1", 5, 0, { agentId: "a2" }),
      hitRow("s2", 6, 1, { agentId: "a1" }),
      hitRow("t2", 7, 99, { agentId: "a2" }),
    ]);
    // a2's 99% is the one drawn rate of 50% or over: the highest glyph.
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(0, "black on agent spark"), ...blanks(8), ["█", "bust"], ["█", "bust"], ["█", "bust"], ["█", "agent spark"], [" 1↯", "bust"]]);
    await ui.unmount();
  });

  // A subagent that made requests and finished, one only waiting, and a teammate at work are none pending or running.
  const teammate: AgentInfo = { ...subagent("running", "tm"), teammateId: "scout@team", type: "teammate", kind: "in_process_teammate" };
  for (const [what, agents] of [
    ["no subagent ever ran", []],
    ["the one that ran finished", [subagent("completed", "a1")]],
    ["one only waits", [subagent("waiting", "a1")]],
    ["only a teammate is running", [teammate]],
  ] as const)
    test(`draws no agent_cache_hits tag when ${what}, and folds the gaps around it`, { options: { layout: withStatus("model,gap-1,agent_cache_hits,gap-2,tokens", "limit_7d,limit_5h,credits,context,turns,agents,cache,cache_hits") } }, async ($, on) => {
      agentsOn(on, () => [...agents]);
      const ui = await hitsDrawn($, on, [hitRow("m1", 1, 99), hitRow("s1", 2, 0, { agentId: "a1" }), hitRow("s2", 3, 99, { agentId: "a1" }), hitRow("t1", 4, 99, { agentId: "tm" })]);
      expect(await ui.findAll({ type: "Box", key: "agent_cache_hits" })).toHaveLength(0);
      expect(rowSpelled((await tagRows(ui))[0]).slice(0, 2)).toEqual(["Opus 5.5", "_2"]);
      await ui.unmount();
    });

  test("draws the agent_cache_hits requests of the running subagents merged by the time each was made, and none of a finished one's once it finishes", async ($, on) => {
    let agents = [subagent("running", "a"), subagent("running", "b")];
    agentsOn(on, () => agents);
    // A at minutes 1 and 3, B at minute 2, over 95% to 99.4%: A's 99.4% the highest glyph, B's 95% the lowest, A's 97.5%
    // the fifth. Once A finishes, B's 95% is the whole range: the highest.
    const ui = await hitsDrawn($, on, [hitRow("a1", 1, 99.4, { agentId: "a" }), hitRow("a2", 3, 97.5, { agentId: "a" }), hitRow("b1", 2, 95, { agentId: "b" })]);
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(95, "black on agent spark"), ...blanks(9), ["█", "agent spark"], ["▁", "agent spark"], ["▅", "agent spark"]]);
    agents = [subagent("completed", "a"), subagent("running", "b")];
    await caughtUp(on, ui);
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(95, "black on agent spark"), ...blanks(11), ["█", "agent spark"]]);
    await ui.unmount();
  });

  // A running subagent's first request, whatever it read, and one that made none yet draw no bust count. Before any
  // request there is no rate to badge, so the blank cells follow the mark and its space.
  for (const [what, rows, cells] of [
    ["the badge 0 on the subagents' spark colour and the agent_cache_hits sparkline with no bust count while running one whose only request wrote it all", [hitRow("s1", 1, 0, { agentId: "a1" })], [badge(0, "black on agent spark"), ...blanks(11), ["█", "bust"]]],
    ["no badge and 12 blank agent_cache_hits cells while running one that made no request yet", [hitRow("m1", 1, 99)], blanks(12)],
  ] as const)
    test(`draws the subagent mark, a space, ${what}`, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, [...rows]);
      expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, ...cells]);
      await ui.unmount();
    });

  // Each tag reads its own length. A main request at 95%, alone in its range, the highest glyph; a subagent's at 100% then
  // 95%, the highest and the lowest of theirs, or 95% alone the highest in 1 cell.
  const BOTH = [hitRow("m1", 1, 95), hitRow("s1", 2, 100, { agentId: "a1" }), hitRow("s2", 3, 95, { agentId: "a1" })];
  for (const [title, options, main, sub] of [
    ["draws 5 agent_cache_hits cells at agent_cache_hits_length 5 while cache_hits keeps 12", { agent_cache_hits_length: 5 }, [badge(95), ...blanks(11), ["█", "spark"]], [badge(95, "black on agent spark"), ...blanks(3), ["█", "agent spark"], ["▁", "agent spark"]]],
    ["keeps agent_cache_hits at 12 cells while cache_hits_length is 3", { cache_hits_length: 3 }, [badge(95), ...blanks(2), ["█", "spark"]], [badge(95, "black on agent spark"), ...blanks(10), ["█", "agent spark"], ["▁", "agent spark"]]],
    ["draws 2 agent_cache_hits cells at agent_cache_hits_length 2.7, a fraction rounded down", { agent_cache_hits_length: 2.7 }, [badge(95), ...blanks(11), ["█", "spark"]], [badge(95, "black on agent spark"), ["█", "agent spark"], ["▁", "agent spark"]]],
    ["draws 1 agent_cache_hits cell at agent_cache_hits_length 0, the shortest it gets", { agent_cache_hits_length: 0 }, [badge(95), ...blanks(11), ["█", "spark"]], [badge(95, "black on agent spark"), ["█", "agent spark"]]],
  ] as const)
    test(title, { options }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, BOTH);
      expect(await hitsParts(ui)).toEqual(main);
      expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, ...sub]);
      await ui.unmount();
    });

  // With no colour set, the subagents' sparks default to rgb(96, 165, 250) and the main tag's to rgb(74, 222, 128).
  test("draws a subagent's request of 50% or over in #60a5fa with no colour set, a main one's in #4ade80", async ($, on) => {
    agentsOn(on, () => [subagent("running", "a1")]);
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 100), hitRow("s1", 2, 100, { agentId: "a1" }), hitRow("s2", 3, 100, { agentId: "a1" })]);
    expect(await hitsParts(ui)).toEqual([badge(100), ...blanks(11), ["█", "spark"]]);
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(100, "black on agent spark"), ...blanks(10), ["█", "agent spark"], ["█", "agent spark"]]);
    await ui.unmount();
  });

  // A subagents' spark colour the person set stays as set over the new default.
  test("draws the agent_cache_hits sparks in agent_hits.spark set blue, the cache_hits ones in their default", { options: { colors: "agent_hits.spark=#0000ff" } }, async ($, on) => {
    agentsOn(on, () => [subagent("running", "a1")]);
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 100), hitRow("s1", 2, 100, { agentId: "a1" }), hitRow("s2", 3, 100, { agentId: "a1" })]);
    expect(await hitsParts(ui)).toEqual([badge(100), ...blanks(11), ["█", "spark"]]);
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(100, "white on blue"), ...blanks(10), ["█", "blue"], ["█", "blue"]]);
    await ui.unmount();
  });

  // Each tag's colours are its own: one tag's bust colour set blue leaves the other's red.
  const BUSTS = [hitRow("m1", 1, 100), hitRow("m2", 2, 2), hitRow("s1", 3, 100, { agentId: "a1" }), hitRow("s2", 4, 2, { agentId: "a1" })];
  for (const [title, colors, main, sub] of [
    ["draws the agent_cache_hits bust and bust count red while hits.bust is blue", "hits.bust=#0000ff", "blue", "bust"],
    ["draws the agent_cache_hits bust and bust count in agent_hits.bust set blue, the cache_hits ones red", "agent_hits.bust=#0000ff", "bust", "blue"],
  ] as const)
    test(title, { options: { colors } }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, BUSTS);
      expect(await hitsParts(ui)).toEqual([badge(2), ...blanks(10), ["█", "spark"], ["█", main], [" 1↯", main]]);
      expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(2, "black on agent spark"), ...blanks(10), ["█", "agent spark"], ["█", sub], [" 1↯", sub]]);
      await ui.unmount();
    });

  // Subagent a's first request at 3 PM writes it all, uncounted; b's first at 3:05 reads 99%. Then the busts each test
  // names, and a's last request at 3:20. Opus 5.5's 2% bust wrote 98,000 tokens for an hour at $8/MTok, $0.784. The
  // range runs over the drawn requests of 50% or over: b's 99% and a's 98.1%, and b's earlier 99% where a row adds it.
  const agentHitsWords = (busts: string) =>
    `Subagents' cache hits: 2 running, their last request read 98.1% of its prompt from the cache. ${busts} Sparks run from 98.1% to 99.0%, red under 50%.`;
  for (const [title, options, rows, text] of [
    ["explains agent_cache_hits with no bust among the running subagents", {}, () => [], () => agentHitsWords("No busts among them.")],
    ["explains 1 priced agent_cache_hits bust in the singular, with its local time and its write's cost", {}, () => [hitAt("a2", localAt(0, 15, 14), 2, { agentId: "a" })], () => agentHitsWords("1 bust among them, at 3:14 PM, wrote the cache again for $0.78.")],
    ["explains 2 agent_cache_hits busts of two subagents by their count, the latest's local time and their writes' cost added up", {}, () => [hitAt("a2", localAt(0, 15, 10), 2, { agentId: "a" }), hitAt("b2", localAt(0, 15, 14), 2, { agentId: "b" })], () => agentHitsWords("2 busts among them, the last at 3:14 PM, wrote the cache again for $1.57.")],
    ["explains unpriced agent_cache_hits busts with no cost", {}, () => [hitAt("a2", localAt(0, 15, 10), 2, { agentId: "a" }), hitAt("b2", localAt(0, 15, 14), 2, { agentId: "b", message: { model: "claude-nova-1", usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 2_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 98_000 } } } })], () => agentHitsWords("2 busts among them, the last at 3:14 PM.")],
    ["explains an agent_cache_hits bust on an earlier day by its date and local time", {}, () => [hitAt("b0", localAt(-1, 15), 99, { agentId: "b" }), hitAt("b2", yesterday, 2, { agentId: "b" })], () => agentHitsWords(`1 bust among them, at ${MONTHS[yesterday.getMonth()]} ${yesterday.getDate()} 3:14 PM, wrote the cache again for $0.78.`)],
    ["explains an agent_cache_hits bust at 3:14:40 PM, off a whole minute, as 3:14 PM", {}, () => [hitAt("a2", localAt(0, 15, 14, 40), 2, { agentId: "a" })], () => agentHitsWords("1 bust among them, at 3:14 PM, wrote the cache again for $0.78.")],
    ["explains an agent_cache_hits bust at 23:59:40 the day before, off a whole minute, by that day's date and 11:59 PM", {}, () => [hitAt("b0", localAt(-1, 15), 99, { agentId: "b" }), hitAt("b2", lastMinute, 2, { agentId: "b" })], () => agentHitsWords(`1 bust among them, at ${MONTHS[lastMinute.getMonth()]} ${lastMinute.getDate()} 11:59 PM, wrote the cache again for $0.78.`)],
    ["explains agent_cache_hits over its subagents' drawn range, the main conversation's 60% left out of it", {}, () => [hitAt("m1", localAt(0, 15, 1), 60)], () => agentHitsWords("No busts among them.")],
  ] as const)
    test(title, { options }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a"), subagent("running", "b")]);
      const ui = await hitsDrawn($, on, [hitAt("a1", localAt(0, 15), 0, { agentId: "a" }), hitAt("b1", localAt(0, 15, 5), 99, { agentId: "b" }), ...rows(), hitAt("a3", localAt(0, 15, 20), 98.1, { agentId: "a" })]);
      expect(await explanationOf(ui, "agent_cache_hits")).toBe(text());
      await ui.unmount();
    });

  // Every subagent pending or running counts, whether or not it made a request.
  for (const [title, agents, rows, text] of [
    ["explains agent_cache_hits while 1 subagent runs and made no request yet by the count alone", [subagent("running", "a")], [], "Subagents' cache hits: 1 running, no request yet."],
    ["counts a pending subagent with no request among the agent_cache_hits running", [subagent("running", "a"), subagent("pending", "b"), subagent("completed", "c")], [hitAt("a1", localAt(0, 15), 99.6, { agentId: "a" })], "Subagents' cache hits: 2 running, their last request read 99.6% of its prompt from the cache. No busts among them. Sparks run from 99.6% to 99.6%, red under 50%."],
  ] as const)
    test(title, async ($, on) => {
      agentsOn(on, () => [...agents]);
      const ui = await hitsDrawn($, on, [hitAt("m1", localAt(0, 15), 99), ...rows]);
      expect(await explanationOf(ui, "agent_cache_hits")).toBe(text);
      await ui.unmount();
    });

  // The spec's subagents: 2 running, as the tests of their explanation above run them, and 1 bust at 3:14 PM.
  test("explains agent_cache_hits in tiers down to the subagents running, their last request's rate, the busts and the latest's time", async ($, on) => {
    agentsOn(on, () => [subagent("running", "a"), subagent("running", "b")]);
    await (await hitsDrawn($, on, [hitAt("a1", localAt(0, 15), 0, { agentId: "a" }), hitAt("b1", localAt(0, 15, 5), 99, { agentId: "b" }), hitAt("a2", localAt(0, 15, 14), 2, { agentId: "a" }), hitAt("a3", localAt(0, 15, 20), 98.1, { agentId: "a" })])).unmount();
    expect(await tiersShown($, on, "agent_cache_hits")).toEqual([
      agentHitsWords("1 bust among them, at 3:14 PM, wrote the cache again for $0.78."),
      "Subagents' cache hits: 2 running, last request 98.1%. 1 bust, at 3:14 PM, $0.78. Sparks 98.1% to 99.0%.",
      "Subagents' hits: 2 running, last 98.1%, 1 bust at 3:14 PM",
      "2 running · 98.1% · 1 bust · 3:14 PM",
    ]);
  });

  // Its shorter tier reads as its full one.
  test("explains agent_cache_hits in tiers down to the subagents running while none of them has made a request", async ($, on) => {
    agentsOn(on, () => [subagent("running", "a")]);
    await (await hitsDrawn($, on, [hitAt("m1", localAt(0, 15), 99)])).unmount();
    expect(await tiersShown($, on, "agent_cache_hits")).toEqual(["Subagents' cache hits: 1 running, no request yet.", "Subagents' hits: 1 running, no request yet", "1 running"]);
  });

  // As the main tag's: the sparkline and the bust count on the grey while explain_row is on, the mark off it and the badge
  // on the subagents' spark colour.
  for (const [title, options, grey] of [
    ["draws the agent_cache_hits sparkline and bust count on the grey while explain_row is on, the mark off it and the badge on the subagents' spark colour", {}, "#373a48"],
    ["draws no part of the agent_cache_hits tag on the grey with explain_row off", { explain_row: false }, undefined],
  ] as const)
    test(title, { options }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, [100, 99, 2].map((rate, i) => hitRow(`s${i}`, i + 1, rate, { agentId: "a1" })));
      const backgrounds = must(await ui.find({ type: "Box", key: "agent_cache_hits" }), "the agent_cache_hits tag").children.map((part) => propsOf(part).backgroundColor);
      expect(backgrounds).toEqual([undefined, "#60a5fa", ...Array.from({ length: 12 }, () => grey), grey]);
      await ui.unmount();
    });

  // Past the default of 12 the scan keeps as many of a subagent's requests as the length sets.
  test("draws a subagent's request in each of 20 agent_cache_hits cells at agent_cache_hits_length 20 once it made 20", { options: { agent_cache_hits_length: 20 } }, async ($, on) => {
    agentsOn(on, () => [subagent("running", "a1")]);
    const ui = await hitsDrawn($, on, Array.from({ length: 20 }, (_, i) => hitRow(`s${i}`, i + 1, 99.9, { agentId: "a1" })));
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(99, "black on agent spark"), ...Array.from({ length: 20 }, () => ["█", "agent spark"])]);
    await ui.unmount();
  });

  // Merged, main requests at minutes 1 and 3 and a subagent's at minute 2, over 95% to 99.4%: 99.4% the highest glyph, 95%
  // the lowest and the badge, 97.5% the fifth.
  const MERGED = { merge_cache_hits: true };
  const glyphs = async (ui: Mounted<"terminal", "PromptHint">) => (await hitsParts(ui)).map(([glyph]) => glyph);
  test("draws the main conversation's and a subagent's requests in the merged cache_hits tag by the time each was made, and keeps a finished subagent's where they were", { options: MERGED }, async ($, on) => {
    let agents = [subagent("running", "a")];
    agentsOn(on, () => agents);
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 99.4), hitRow("m2", 3, 97.5), hitRow("a1", 2, 95, { agentId: "a" })]);
    const drawn = [" 95 ", ...Array.from({ length: 9 }, () => " "), "█", "▁", "▅"];
    expect(await glyphs(ui)).toEqual(drawn);
    agents = [subagent("completed", "a")];
    await caughtUp(on, ui);
    expect(await glyphs(ui)).toEqual(drawn);
    await ui.unmount();
  });

  // One range over both sources' drawn requests, 99% to 100%: the main 99% the lowest glyph, its 99.5% the fifth, the
  // subagent's 100% the highest, each in its source's spark colour, under the badge of the lowest of all three.
  test("scales the main conversation's and a subagent's requests in the merged cache_hits tag against one range, each cell in its source's spark colour", { options: MERGED }, async ($, on) => {
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 99), hitRow("m2", 2, 99.5), hitRow("a1", 3, 100, { agentId: "a" })]);
    expect(await hitsParts(ui)).toEqual([badge(99), ...blanks(9), ["▁", "spark"], ["▅", "spark"], ["█", "agent spark"]]);
    await ui.unmount();
  });

  // The subagents' bust colour set blue, apart from the main tag's default: over 94% to 100%, a subagent's 99% and 94%
  // draw their sparks in its own default blue, #60a5fa, its 2% in blue; the main conversation's in the main tag's colours.
  test("draws each merged cache_hits cell in the colours of the tag its request came from", { options: { ...MERGED, colors: "agent_hits.bust=#0000ff" } }, async ($, on) => {
    const ui = await hitsDrawn($, on, [
      hitRow("m1", 1, 100),
      hitRow("a1", 2, 99, { agentId: "a" }),
      hitRow("a2", 3, 94, { agentId: "a" }),
      hitRow("a3", 4, 2, { agentId: "a" }),
      hitRow("m2", 5, 94),
      hitRow("m3", 6, 2),
    ]);
    expect(await hitsParts(ui)).toEqual([badge(2), ...blanks(6), ["█", "spark"], ["▇", "agent spark"], ["▁", "agent spark"], ["█", "blue"], ["▁", "spark"], ["█", "bust"], [" 2↯", "bust"]]);
    await ui.unmount();
  });

  // The subagents' spark colour set blue tells the two apart: the merged tag's badge stays on the main tag's.
  test("draws the merged cache_hits badge on the main tag's spark colour while agent_hits.spark is set blue", { options: { ...MERGED, colors: "agent_hits.spark=#0000ff" } }, async ($, on) => {
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 100), hitRow("a1", 2, 100, { agentId: "a" })]);
    expect(await hitsParts(ui)).toEqual([badge(100), ...blanks(10), ["█", "spark"], ["█", "blue"]]);
    await ui.unmount();
  });

  test("draws no agent_cache_hits tag while merge_cache_hits is on and a subagent runs, and folds the gaps around it", { options: { ...MERGED, layout: withStatus("model,gap-1,agent_cache_hits,gap-2,tokens", "limit_7d,limit_5h,credits,context,turns,agents,cache,cache_hits") } }, async ($, on) => {
    agentsOn(on, () => [subagent("running", "a1")]);
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 99), hitRow("s1", 2, 0, { agentId: "a1" }), hitRow("s2", 3, 99, { agentId: "a1" })]);
    expect(await ui.findAll({ type: "Box", key: "agent_cache_hits" })).toHaveLength(0);
    expect(rowSpelled((await tagRows(ui))[0]).slice(0, 2)).toEqual(["Opus 5.5", "_2"]);
    await ui.unmount();
  });

  // Main requests at minutes 1 to 3 and a subagent's 9 at minutes 4 to 12: the subagents' length of 3 cuts none of them.
  test("draws the newest 12 requests of all sources in the merged cache_hits tag at agent_cache_hits_length 3 and cache_hits_length 12", { options: { ...MERGED, agent_cache_hits_length: 3, cache_hits_length: 12 } }, async ($, on) => {
    const ui = await hitsDrawn($, on, [...[1, 2, 3].map((minute) => hitRow(`m${minute}`, minute, 100)), ...Array.from({ length: 9 }, (_, i) => hitRow(`s${i}`, 4 + i, 100, { agentId: "a1" }))]);
    expect(await hitsParts(ui)).toEqual([badge(100), ...Array.from({ length: 3 }, () => ["█", "spark"]), ...Array.from({ length: 9 }, () => ["█", "agent spark"])]);
    await ui.unmount();
  });

  for (const [what, options] of [
    ["unset", {}],
    ["false", { merge_cache_hits: false }],
  ] as const)
    test(`draws cache_hits and agent_cache_hits as two tags while merge_cache_hits is ${what}`, { options }, async ($, on) => {
      agentsOn(on, () => [subagent("running", "a1")]);
      const ui = await hitsDrawn($, on, [hitRow("m1", 1, 100), hitRow("s1", 2, 100, { agentId: "a1" }), hitRow("s2", 3, 100, { agentId: "a1" })]);
      expect(await hitsParts(ui)).toEqual([badge(100), ...blanks(11), ["█", "spark"]]);
      expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(100, "black on agent spark"), ...blanks(10), ["█", "agent spark"], ["█", "agent spark"]]);
      await ui.unmount();
    });

  // Counted: the main conversation's 2% and finished subagent b's 1%. Uncounted: the session's first main request, the
  // first after the compaction, and each subagent's first. The main tag's bust colour set blue, the subagents' red.
  test("counts the main conversation's and every subagent's busts in the merged cache_hits tag, a finished one's too, in the main tag's bust colour", { options: { ...MERGED, colors: "hits.bust=#0000ff" } }, async ($, on) => {
    agentsOn(on, () => [subagent("completed", "b"), subagent("running", "a")]);
    const ui = await hitsDrawn($, on, [
      hitRow("m1", 1, 0),
      hitRow("m2", 2, 2),
      hitRow("b1", 3, 0, { agentId: "b" }),
      hitRow("b2", 4, 1, { agentId: "b" }),
      boundaryRow(5),
      hitRow("m6", 6, 3),
      hitRow("a1", 7, 0, { agentId: "a" }),
      hitRow("a2", 8, 99, { agentId: "a" }),
      hitRow("m9", 9, 99),
    ]);
    // The two 99% requests are the whole range: each the highest glyph.
    expect(await hitsParts(ui)).toEqual([badge(0), ...blanks(4), ["█", "blue"], ["█", "blue"], ["█", "bust"], ["█", "bust"], ["█", "blue"], ["█", "bust"], ["█", "agent spark"], ["█", "spark"], [" 2↯", "blue"]]);
    await ui.unmount();
  });

  test("draws the main conversation's requests alone in the merged cache_hits tag before any subagent made a request", { options: MERGED }, async ($, on) => {
    const ui = await hitsDrawn($, on, [hitRow("m1", 1, 100), hitRow("m2", 2, 94)]);
    expect(await hitsParts(ui)).toEqual([badge(94), ...blanks(10), ["█", "spark"], ["▁", "spark"]]);
    await ui.unmount();
  });

  test("draws no merged cache_hits tag before the main conversation's first request, though a subagent made some", { options: MERGED }, async ($, on) => {
    agentsOn(on, () => [subagent("running", "a1")]);
    const ui = await hitsDrawn($, on, [hitRow("s1", 1, 0, { agentId: "a1" }), hitRow("s2", 2, 99, { agentId: "a1" })]);
    expect(await ui.findAll({ type: "Box", key: "cache_hits" })).toHaveLength(0);
    await ui.unmount();
  });

  // Merged, the merged tag reads its own length, whatever the two tags' own options say. BOTH over 95% to 100%: the main
  // 95% the lowest glyph, the subagent's 100% the highest and its 95% the lowest; in 1 cell the 95% alone the highest.
  const OTHERS = { cache_hits_length: 3, agent_cache_hits_length: 2 };
  for (const [title, options, parts] of [
    ["draws the merged cache_hits tag at the merged_cache_hits_length default, 12 cells, while the two other cache hits lengths are set", { ...MERGED, ...OTHERS }, [badge(95), ...blanks(9), ["▁", "spark"], ["█", "agent spark"], ["▁", "agent spark"]]],
    ["draws the merged cache_hits tag at merged_cache_hits_length 30 while cache_hits_length is 12", { ...MERGED, merged_cache_hits_length: 30, cache_hits_length: 12 }, [badge(95), ...blanks(27), ["▁", "spark"], ["█", "agent spark"], ["▁", "agent spark"]]],
    ["draws 2 merged cache_hits cells at merged_cache_hits_length 2.7, a fraction rounded down", { ...MERGED, merged_cache_hits_length: 2.7 }, [badge(95), ["█", "agent spark"], ["▁", "agent spark"]]],
    ["draws 1 merged cache_hits cell at merged_cache_hits_length 0, the shortest it gets", { ...MERGED, merged_cache_hits_length: 0 }, [badge(95), ["█", "agent spark"]]],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await hitsDrawn($, on, BOTH);
      expect(await hitsParts(ui)).toEqual(parts);
      await ui.unmount();
    });

  // Past both tags' own lengths of 12 the scan keeps as many of each source's requests as the merged length sets.
  test("draws a request in each of 30 merged cache_hits cells at merged_cache_hits_length 30 once the main conversation and a subagent made 15 each", { options: { ...MERGED, merged_cache_hits_length: 30 } }, async ($, on) => {
    const ui = await hitsDrawn($, on, [...Array.from({ length: 15 }, (_, i) => hitRow(`m${i}`, i + 1, 100)), ...Array.from({ length: 15 }, (_, i) => hitRow(`s${i}`, 16 + i, 100, { agentId: "a1" }))]);
    expect(await hitsParts(ui)).toEqual([badge(100), ...Array.from({ length: 15 }, () => ["█", "spark"]), ...Array.from({ length: 15 }, () => ["█", "agent spark"])]);
    await ui.unmount();
  });

  // The main conversation's first request at 3 PM and subagent a's at 3:05 write it all, uncounted; then the busts each
  // test names, and the main conversation's last request at 3:20. Opus 5.5's 2% bust wrote 98,000 tokens for an hour at
  // $8/MTok, $0.784. Every other request drawn is a bust, so the range is the last request's 99.6% unless a row adds one.
  const mergedWords = (busts: string, range = "99.6% to 99.6%") => `Cache hits with subagents: the last request read 99.6% of its prompt from the cache. ${busts} Sparks run from ${range}, red under 50%.`;
  const unpricedBust = (id: string, at: Date) => hitAt(id, at, 2, { agentId: "a", message: { model: "claude-nova-1", usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 2_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 98_000 } } } });
  for (const [title, options, rows, text] of [
    ["explains the merged cache_hits tag as Cache hits with subagents with no bust", MERGED, () => [], mergedWords("No busts this session.")],
    ["explains the merged cache_hits tag as Cache hits with subagents over one range of a subagent's 97.2% and the main conversation's 100%", MERGED, () => [hitAt("a2", localAt(0, 15, 10), 97.2, { agentId: "a" }), hitAt("m2", localAt(0, 15, 15), 100)], mergedWords("No busts this session.", "97.2% to 100.0%")],
    ["explains the merged cache_hits tag as Cache hits with subagents with a main and a subagent's priced bust added up", MERGED, () => [hitAt("m2", localAt(0, 15, 10), 2), hitAt("a2", localAt(0, 15, 14), 2, { agentId: "a" })], mergedWords("2 busts this session, the last at 3:14 PM, wrote the cache again for $1.57.")],
    ["explains the merged cache_hits tag as Cache hits with subagents with a subagent's unpriced bust, with no cost", MERGED, () => [hitAt("m2", localAt(0, 15, 10), 2), unpricedBust("a2", localAt(0, 15, 14))], mergedWords("2 busts this session, the last at 3:14 PM.")],
  ] as const)
    test(title, { options }, async ($, on) => {
      const ui = await hitsDrawn($, on, [firstHit(), hitAt("a1", localAt(0, 15, 5), 0, { agentId: "a" }), ...rows(), hitAt("last", localAt(0, 15, 20), 99.6)]);
      expect(await explanationOf(ui, "cache_hits")).toBe(text);
      await ui.unmount();
    });

  // On the requests the tests above draw, the merged tag's tiers name the subagents in the shorter and the short tier.
  for (const [title, rows, shown] of [
    [
      "explains the merged cache_hits tag in tiers down to the last request's rate, the busts and the latest's time, a main and a subagent's bust priced",
      () => [hitAt("m2", localAt(0, 15, 10), 2), hitAt("a2", localAt(0, 15, 14), 2, { agentId: "a" })],
      [
        mergedWords("2 busts this session, the last at 3:14 PM, wrote the cache again for $1.57."),
        "Cache hits with subagents: last request 99.6%. 2 busts, the last at 3:14 PM, $1.57. Sparks 99.6% to 99.6%.",
        "Hits with subagents: last 99.6%, 2 busts, last 3:14 PM",
        "99.6% · 2 busts · 3:14 PM",
      ],
    ],
    [
      "explains the merged cache_hits tag in tiers down to the last request's rate and no busts, over one range of a subagent's 97.2% and the main conversation's 100%",
      () => [hitAt("a2", localAt(0, 15, 10), 97.2, { agentId: "a" }), hitAt("m2", localAt(0, 15, 15), 100)],
      [mergedWords("No busts this session.", "97.2% to 100.0%"), "Cache hits with subagents: last request 99.6%. No busts. Sparks 97.2% to 100.0%.", "Hits with subagents: last 99.6%, no busts", "99.6% · no busts"],
    ],
    [
      "explains the merged cache_hits tag in tiers down to the last request's rate, the busts and the latest's time, with no cost while a subagent's bust is unpriced",
      () => [hitAt("m2", localAt(0, 15, 10), 2), unpricedBust("a2", localAt(0, 15, 14))],
      [
        mergedWords("2 busts this session, the last at 3:14 PM."),
        "Cache hits with subagents: last request 99.6%. 2 busts, the last at 3:14 PM. Sparks 99.6% to 99.6%.",
        "Hits with subagents: last 99.6%, 2 busts, last 3:14 PM",
        "99.6% · 2 busts · 3:14 PM",
      ],
    ],
    [
      "explains the merged cache_hits tag in tiers down to the last request's rate and a subagent's one bust's time, in the singular",
      () => [hitAt("a2", localAt(0, 15, 14), 2, { agentId: "a" })],
      [
        mergedWords("1 bust this session, at 3:14 PM, wrote the cache again for $0.78."),
        "Cache hits with subagents: last request 99.6%. 1 bust, at 3:14 PM, $0.78. Sparks 99.6% to 99.6%.",
        "Hits with subagents: last 99.6%, 1 bust at 3:14 PM",
        "99.6% · 1 bust · 3:14 PM",
      ],
    ],
  ] as const)
    test(title, { options: MERGED }, async ($, on) => {
      await (await hitsDrawn($, on, [firstHit(), hitAt("a1", localAt(0, 15, 5), 0, { agentId: "a" }), ...rows(), hitAt("last", localAt(0, 15, 20), 99.6)])).unmount();
      expect(await tiersShown($, on, "cache_hits")).toEqual(shown);
    });

  // Only busts drawn after the two first requests: the main conversation's 2% and the subagent's 3%, which wrote 98,000
  // and 97,000 tokens for an hour at $8/MTok, $0.784 and $0.776.
  test("explains the merged cache_hits tag in tiers down to the last request's rate, the busts and the latest's time, every request drawn under 50%", { options: MERGED }, async ($, on) => {
    await (await hitsDrawn($, on, [firstHit(), hitAt("a1", localAt(0, 15, 5), 0, { agentId: "a" }), hitAt("m2", localAt(0, 15, 10), 2), hitAt("a2", localAt(0, 15, 14), 3, { agentId: "a" })])).unmount();
    expect(await tiersShown($, on, "cache_hits")).toEqual([
      "Cache hits with subagents: the last request read 3.0% of its prompt from the cache. 2 busts this session, the last at 3:14 PM, wrote the cache again for $1.56. Every request drawn read under 50%, in red.",
      "Cache hits with subagents: last request 3.0%. 2 busts, the last at 3:14 PM, $1.56. All drawn under 50%.",
      "Hits with subagents: last 3.0%, 2 busts, last 3:14 PM",
      "3.0% · 2 busts · 3:14 PM",
    ]);
  });

  test("keeps cache_hits and agent_cache_hits at their own lengths at merged_cache_hits_length 3 while merge_cache_hits is off", { options: { merged_cache_hits_length: 3 } }, async ($, on) => {
    agentsOn(on, () => [subagent("running", "a1")]);
    const ui = await hitsDrawn($, on, BOTH);
    expect(await hitsParts(ui)).toEqual([badge(95), ...blanks(11), ["█", "spark"]]);
    expect(await hitsParts(ui, "agent_cache_hits")).toEqual([MARK, badge(95, "black on agent spark"), ...blanks(10), ["█", "agent spark"], ["▁", "agent spark"]]);
    await ui.unmount();
  });

  // 81 prompts sent, `main` requests of the main session, and for each subagent by its id the requests it made, its
  // transcript's lines read by the token scan. No subagent is in the running list: a finished one counts too.
  async function turnsDrawn($: Engine, on: On, main: number, agents: Record<string, number> = {}, prompts = 81) {
    on("session.turns", () => ({ value: prompts }));
    const rows = [...Array.from({ length: main }, (_, i) => hitRow(`m${i}`, 1, 100)), ...Object.entries(agents).flatMap(([id, n]) => Array.from({ length: n }, (_, i) => hitRow(`${id}${i}`, 2, 100, { agentId: id })))];
    return hitsDrawn($, on, rows);
  }
  // A chip's mark and value as drawn, or none when the chip did not draw.
  const chipOf = async (ui: Mounted<"terminal", "PromptHint">, key: string) => {
    const chip = await ui.find({ type: "Box", key });
    return chip && [flat(chip.children[0]), flat(chip.children[1])];
  };

  test("draws the prompts and the main session's requests in turns, and the subagent mark and 2 / 265 in agent_turns once two finished subagents made 265 requests", async ($, on) => {
    const ui = await turnsDrawn($, on, 965, { a: 200, b: 65 });
    expect(await chipOf(ui, "turns")).toEqual([" ⏎ ", " 81 / 965 "]);
    expect(await chipOf(ui, "agent_turns")).toEqual([" \uf0e7 ", " 2 / 265 "]);
    await ui.unmount();
  });

  test("draws no agent_turns tag before any subagent has run, and folds the gaps around it", { options: { layout: withStatus("model,gap-1,agent_turns,gap-2,tokens", "limit_7d,limit_5h,credits,context,turns,agents,cache,cache_hits,agent_cache_hits") } }, async ($, on) => {
    const ui = await turnsDrawn($, on, 3);
    expect(await ui.findAll({ type: "Box", key: "agent_turns" })).toHaveLength(0);
    expect(rowSpelled((await tagRows(ui))[0]).slice(0, 2)).toEqual(["Opus 5.5", "_2"]);
    await ui.unmount();
  });

  test("draws the prompts and the requests of the main session and every subagent added up in turns, 81 / 1230, and no agent_turns tag where the layout places it, while merge_turns is on", { options: { merge_turns: true, layout: withStatus("model,gap-1,agent_turns,gap-2,turns", "limit_7d,limit_5h,credits,context,tokens,agents,cache,cache_hits,agent_cache_hits") } }, async ($, on) => {
    const ui = await turnsDrawn($, on, 965, { a: 200, b: 65 });
    expect(await chipOf(ui, "turns")).toEqual([" ⏎ ", " 81 / 1230 "]);
    expect(await ui.findAll({ type: "Box", key: "agent_turns" })).toHaveLength(0);
    expect(rowSpelled((await tagRows(ui))[0]).slice(0, 2)).toEqual(["Opus 5.5", "_2"]);
    await ui.unmount();
  });

  for (const [what, options] of [
    ["unset", {}],
    ["false", { merge_turns: false }],
  ] as const)
    test(`draws turns and agent_turns as two tags while merge_turns is ${what}`, { options }, async ($, on) => {
      const ui = await turnsDrawn($, on, 965, { a: 200, b: 65 });
      expect(await chipOf(ui, "turns")).toEqual([" ⏎ ", " 81 / 965 "]);
      expect(await chipOf(ui, "agent_turns")).toEqual([" \uf0e7 ", " 2 / 265 "]);
      await ui.unmount();
    });

  test("draws the turns tag as it does with merge_turns off while it is on and no subagent has run", { options: { merge_turns: true } }, async ($, on) => {
    const ui = await turnsDrawn($, on, 3);
    expect(await chipOf(ui, "turns")).toEqual([" ⏎ ", " 81 / 3 "]);
    await ui.unmount();
  });

  // Left out of a saved layout, agent_turns goes after the tag before it in the default order, touching it.
  test("draws agent_turns after turns in a saved layout that lists turns but not agent_turns", { options: { layout: withStatus("model,gap-1,turns,gap-1,tokens", "limit_7d,limit_5h,credits,context,agents,cache,cache_hits,agent_cache_hits") } }, async ($, on) => {
    const ui = await turnsDrawn($, on, 965, { a: 200, b: 65 });
    expect(rowSpelled((await tagRows(ui))[0]).slice(1, 4)).toEqual(["_1", "⏎  81 / 965", "\uf0e7  2 / 265"]);
    await ui.unmount();
  });

  test("explains the turns tag with the prompts and the main session's requests alone while merge_turns is off and a subagent has run", async ($, on) => {
    const ui = await turnsDrawn($, on, 965, { a: 200, b: 65 });
    expect(await explanationOf(ui, "turns")).toBe("Prompts sent / the main session's requests for them: 81 / 965.");
    await ui.unmount();
  });

  // Nothing answers the token scan's session id or transcript search, so it never stores a count and the tag shows the
  // 81 prompts alone.
  test("explains the turns tag in tiers down to the prompts before the token scan has run", async ($, on) => {
    stubHint(on, START);
    on("session.turns", () => ({ value: 81 }));
    await startWithLimits($, on);
    expect(await tiersShown($, on, "turns")).toEqual(["Prompts sent: 81.", "Prompts: 81", "81"]);
  });

  test("explains the turns tag in tiers down to the prompts and the main session's requests while merge_turns is off", async ($, on) => {
    await (await turnsDrawn($, on, 965, { a: 200, b: 65 })).unmount();
    expect(await tiersShown($, on, "turns")).toEqual(["Prompts sent / the main session's requests for them: 81 / 965.", "Prompts / requests: 81 / 965.", "Prompts / requests: 81 / 965", "81 / 965"]);
  });

  test("explains the turns tag in tiers down to the prompts and the requests with subagents while merge_turns is on and no subagent has run", { options: { merge_turns: true } }, async ($, on) => {
    await (await turnsDrawn($, on, 3)).unmount();
    expect(await tiersShown($, on, "turns")).toEqual(["Prompts sent / the requests of the main session and its subagents for them: 81 / 3.", "Prompts / requests with subagents: 81 / 3.", "Prompts / requests: 81 / 3", "81 / 3"]);
  });

  test("explains the turns tag in tiers down to the prompts, the requests with subagents and the subagents' count and requests once one has run while merge_turns is on", { options: { merge_turns: true } }, async ($, on) => {
    await (await turnsDrawn($, on, 965, { a: 200, b: 65 })).unmount();
    expect(await tiersShown($, on, "turns")).toEqual([
      "Prompts sent / the requests of the main session and its subagents for them: 81 / 1230. Subagents run / their requests: \uf0e7 2 / 265.",
      "Prompts / requests with subagents: 81 / 1230. Subagents / requests: \uf0e7 2 / 265.",
      "Prompts / requests: 81 / 1230, \uf0e7 2 / 265",
      "81 / 1230 \uf0e7 2 / 265",
    ]);
  });

  test("explains the agent_turns tag with how many subagents ran and the requests they made", async ($, on) => {
    const ui = await turnsDrawn($, on, 965, { a: 200, b: 65 });
    expect(await explanationOf(ui, "agent_turns")).toBe("Subagents run / their requests: \uf0e7 2 / 265.");
    await ui.unmount();
  });

  test("explains the agent_turns tag in tiers down to the subagent mark, how many ran and their requests", async ($, on) => {
    await (await turnsDrawn($, on, 965, { a: 200, b: 65 })).unmount();
    expect(await tiersShown($, on, "agent_turns")).toEqual(["Subagents run / their requests: \uf0e7 2 / 265.", "Subagents / requests: \uf0e7 2 / 265.", "Subagents / requests: \uf0e7 2 / 265", "\uf0e7 2 / 265"]);
  });

  // Each line as wide as the tier it shows, so a tier above it does not fit. Merged, 12 prompts with 340 requests: the main
  // session's 220 and 3 subagents' 120. Unmerged, 2 subagents' 265.
  for (const [title, options, tag, main, agents, prompts, shown] of [
    ["the merged turns tag at the subagent mark and the values alone where only they fit", { merge_turns: true }, "turns", 220, { a: 40, b: 40, c: 40 }, 12, "12 / 340 \uf0e7 3 / 120"],
    ["the agent_turns tag in its shorter tier where that is the first that fits", {}, "agent_turns", 965, { a: 200, b: 65 }, 81, "Subagents / requests: \uf0e7 2 / 265."],
  ] as const)
    test(`explains ${title}`, { options }, async ($, on) => {
      await (await turnsDrawn($, on, main, agents, prompts)).unmount();
      const ui = await mountHint($, false, [...shown].length);
      await caughtUp(on, ui);
      expect(await explanationOf(ui, tag)).toBe(shown);
      await ui.unmount();
    });

  // The folders, branch and worktree are parts of their own, parted by the default order's gaps, or touching without.
  for (const [options, spelled] of [
    [{}, ["spike › cc-mods", "_1", "⎇ develop ⎇ feat/gitline", "_1", "⎇ spike", "_1"]],
    [{ layout: withGit("folders,branch,worktree,pr,review,comments,sync,conflict,checks,changes") }, ["spike › cc-mods", "⎇ develop ⎇ feat/gitline", "⎇ spike"]],
  ] as const)
  test(`draws the repository row from local git: branch ancestry, worktree, sync, conflict and changes${"layout" in options ? ", with no gaps" : ""}`, { options }, async ($, on) => {
    stubHint(on, START);
    // A branch made off develop in a linked worktree, on no remote, one behind origin/main with a merge that conflicts.
    const out: Record<string, { stdout: string; exitCode?: number }> = {
      "rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
        { stdout: "/r/.git\n/r/.git/worktrees/spike\n/wt/spike\nfeat/gitline\n", exitCode: 128 },
      "symbolic-ref refs/remotes/origin/HEAD": { stdout: "refs/remotes/origin/main\n" },
      "config init.defaultBranch": { stdout: "trunk\n" },
      "for-each-ref --count=1 --format=%(refname:short) refs/remotes/*/feat/gitline": { stdout: "" },
      "diff --numstat HEAD": { stdout: "100\t5\ta.ts\n20\t3\tb.ts\n-\t-\tlogo.png\n" },
      "ls-files --unmerged": { stdout: "" },
      "rev-parse --verify origin/main": { stdout: "abc\n" },
      "rev-list --left-right --count HEAD...origin/main": { stdout: "2\t1\n" },
      "merge-tree --write-tree HEAD origin/main": { stdout: "", exitCode: 1 },
      "reflog show feat/gitline --format=%gs": { stdout: "commit: wip\nbranch: Created from refs/heads/develop\n" },
    };
    const ran: string[] = [];
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/wt/spike" }));
    on("session.cwd", () => ({ value: "/wt/spike/cc-mods" }));
    on("fs.exists", () => ({ value: false }));
    on("process.run", (_$, e) => {
      const [bin, ...args] = e.argv;
      if (bin !== "git") return { value: { exitCode: 1, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
      const key = args.filter((a) => a !== "--no-optional-locks").join(" ");
      ran.push(key);
      const hit = out[key] ?? { stdout: "", exitCode: 1 };
      return { value: { exitCode: hit.exitCode ?? 0, stdout: hit.stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/wt/spike/cc-mods" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });

    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "+120 -8 ~2" })).toBeDefined();
    for (const text of ["↑2? ↓1?", "\uf071"]) {
      expect(await ui.find({ type: "Box", text })).toBeDefined();
    }
    // The folders link to their places on disk: the project, the shell's folder, and the checkout (here a worktree)
    // for the branch and the worktree.
    const hrefs = (await ui.findAll({ type: "Link" })).map((l) => l.props.href);
    expect(hrefs).toEqual(["file:///wt/spike", "file:///wt/spike/cc-mods", "file:///wt/spike", "file:///wt/spike"]);
    // Flush: a segment starts at its first glyph, a gap after the one before parting them.
    expect(rowSpelled((await tagRows(ui))[0]).slice(0, spelled.length)).toEqual(spelled);
    // Nothing unknown was asked of git.
    expect(ran.filter((k) => !(k in out))).toEqual([]);
    await ui.unmount();
  });

  test("without a remote, takes init.defaultBranch as the default branch", async ($, on) => {
    stubHint(on, START);
    // A repository with no remote at all, a branch made off trunk.
    const out: Record<string, string> = {
      "rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
        "/r/.git\n/r/.git\n/r\nfeat\n",
      "config init.defaultBranch": "trunk\n",
      "reflog show feat --format=%gs": "branch: Created from refs/heads/trunk\n",
    };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    on("process.run", (_$, e) => {
      const stdout = out[e.argv.slice(1).filter((a) => a !== "--no-optional-locks").join(" ")];
      return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });

    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ feat" })).toBeDefined();
    expect(await ui.find({ type: "Box", text: "⎇ trunk ⎇ feat" })).toBeUndefined();
    await ui.unmount();
  });

  test("parts the default branch from the folder by the default order's gap, where no ⎇ does", async ($, on) => {
    stubHint(on, START);
    const out: Record<string, string> = {
      "rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
        "/r/cc-mods/.git\n/r/cc-mods/.git\n/r/cc-mods\ntrunk\n",
      "config init.defaultBranch": "trunk\n",
    };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r/cc-mods" }));
    on("session.cwd", () => ({ value: "/r/cc-mods" }));
    on("fs.exists", () => ({ value: false }));
    on("process.run", (_$, e) => {
      const stdout = out[e.argv.slice(1).filter((a) => a !== "--no-optional-locks").join(" ")];
      return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r/cc-mods" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });

    await caughtUp(on, ui);
    const rows = await tagRows(ui);
    // The gaps after trunk, before parts with nothing to show, are dropped at the row's end.
    expect(rowSpelled(rows[0])).toEqual(["cc-mods", "_1", "trunk"]);
    await ui.unmount();
  });

  // While the order pane shows, a part with nothing to show draws a made-up value, so it can be placed.
  test("draws every git part while the order pane shows, and only what there is once it closes", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    const out: Record<string, string> = {
      "rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
        "/r/cc-mods/.git\n/r/cc-mods/.git\n/r/cc-mods\ntrunk\n",
      "config init.defaultBranch": "trunk\n",
    };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r/cc-mods" }));
    on("session.cwd", () => ({ value: "/r/cc-mods" }));
    on("fs.exists", () => ({ value: false }));
    on("process.run", (_$, e) => {
      const stdout = out[e.argv.slice(1).filter((a) => a !== "--no-optional-locks").join(" ")];
      return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });
    // The engine's record of the mod's open panes.
    let isOpen = false;
    on("ui.panes", () => ({ value: isOpen ? [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] : [] }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r/cc-mods" });
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    const glyphs = async () => (await ui.findAll({ type: "Text" })).map(glyph).join("");
    await caughtUp(on, ui);
    expect(await glyphs()).not.toContain("PR #");

    isOpen = true;
    await clock.advance(100);
    await caughtUp(on, ui);
    // The real folder and branch, and made-up values for the rest.
    const spelled = rowSpelled((await tagRows(ui))[0]);
    for (const text of ["cc-mods", "trunk", "⎇ spike", "PR #42", "↑2? ↓1?", "+12 -3 ~2"]) expect(spelled).toContain(text);

    isOpen = false;
    await clock.advance(100);
    await caughtUp(on, ui);
    expect(rowSpelled((await tagRows(ui))[0])).toEqual(["cc-mods", "_1", "trunk"]);
    await ui.unmount();
  });

  test("draws every status tag while the order pane shows, and an offer that does not hold as a dim line naming it, the explanation line's naming cut to its one row", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    let isOpen = false;
    on("ui.panes", () => ({ value: isOpen ? [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] : [] }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    const chips = async () => {
      const keys = await Promise.all(["seven_day", "five_hour", "context", "turns", "agent_turns", "tokens", "agents", "cache"].map(async (key) => ((await ui.find({ type: "Box", key })) ? [key] : [])));
      return keys.flat();
    };
    expect(await chips()).toEqual([]);

    isOpen = true;
    await clock.advance(100);
    await caughtUp(on, ui);
    expect(await chips()).toEqual(["seven_day", "five_hour", "context", "turns", "agent_turns", "tokens", "agents", "cache"]);
    expect(await ui.find({ type: "Text", text: /smart zone: compaction: shows when it applies/ })).toBeDefined();
    // The blank explanation line names itself, dim, inside its own line.
    expect((await ui.find({ type: "Box", key: "explain" }))?.text).toMatch(/explanation line/);
    expect((await ui.find({ type: "Text", text: /explanation line/ }))?.props.dimColor).toBe(true);
    // In a narrow pane the engine cuts it with `…` rather than wrapping it onto a second row; the offers' naming lines
    // keep their wrap.
    expect((await ui.find({ type: "Text", text: /explanation line/ }))?.props.wrap).toBe("truncate-end");
    expect((await ui.find({ type: "Text", text: /smart zone: compaction/ }))?.props.wrap).toBeUndefined();

    isOpen = false;
    await clock.advance(100);
    await caughtUp(on, ui);
    expect(await chips()).toEqual([]);
    expect(await ui.find({ type: "Text", text: /shows when it applies/ })).toBeUndefined();
    expect((await ui.find({ type: "Box", key: "explain" }))?.text).toBe("");
    await ui.unmount();
  });

  test("draws a made-up cache_hits sparkline while the order pane shows and no main request was made", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    let isOpen = false;
    on("ui.panes", () => ({ value: isOpen ? [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] : [] }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect(await ui.findAll({ type: "Box", key: "cache_hits" })).toHaveLength(0);

    isOpen = true;
    await clock.advance(100);
    await caughtUp(on, ui);
    // The made-up rates over 94% to 100%, 0.75 points a glyph: 97.2% the fifth, 99.1% and 98.6% the seventh, 11.4% a bust
    // and the badge.
    const sample = await hitsParts(ui);
    expect(sample).toEqual([badge(11), ...[..."██▅█▁█"].map((glyph) => [glyph, "spark"]), ["█", "bust"], ...[..."▇█▇██"].map((glyph) => [glyph, "spark"]), [" 1↯", "bust"]]);

    isOpen = false;
    await clock.advance(100);
    await caughtUp(on, ui);
    expect(await ui.findAll({ type: "Box", key: "cache_hits" })).toHaveLength(0);
    await ui.unmount();
  });

  test("draws a made-up agent_cache_hits sparkline while the order pane shows and no subagent is running", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    let isOpen = false;
    on("ui.panes", () => ({ value: isOpen ? [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] : [] }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect(await ui.findAll({ type: "Box", key: "agent_cache_hits" })).toHaveLength(0);

    isOpen = true;
    await clock.advance(100);
    await caughtUp(on, ui);
    const sample = await hitsParts(ui, "agent_cache_hits");
    expect(sample.slice(0, 2)).toEqual([MARK, badge(11, "black on agent spark")]);
    expect(sample.slice(2, 14).every(([glyph]) => glyph !== " ")).toBe(true);
    expect(await explanationOf(ui, "agent_cache_hits")).toMatch(/^Subagents' cache hits: \d+ running, their last request read /);

    isOpen = false;
    await clock.advance(100);
    await caughtUp(on, ui);
    expect(await ui.findAll({ type: "Box", key: "agent_cache_hits" })).toHaveLength(0);
    await ui.unmount();
  });

  test("draws no made-up agent_cache_hits sparkline while the order pane shows and merge_cache_hits is on, and a made-up merged cache_hits one in both tags' spark colours", { options: { merge_cache_hits: true } }, async ($, on) => {
    stubHint(on, START);
    clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("ui.panes", () => ({ value: [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect(await ui.findAll({ type: "Box", key: "cache_hits" })).toHaveLength(1);
    const sample = await hitsParts(ui);
    expect(sample[0]).toEqual(badge(11));
    const colours = new Set(sample.map(([, colour]) => colour));
    expect([colours.has("spark"), colours.has("agent spark")]).toEqual([true, true]);
    expect(await ui.findAll({ type: "Box", key: "agent_cache_hits" })).toHaveLength(0);
    await ui.unmount();
  });

  // The token scan has read the main session's 3 requests and no subagent's. The costs merged or not, the subagents' turns
  // show made-up values while merge_turns is off; on, none, and the turns tag counts the session's own requests alone.
  const ORDERING = [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }];
  for (const mergeCosts of [false, true])
    test(`draws a made-up agent_turns chip while the order pane shows and no subagent has run, with merge_turns off and merge_costs ${mergeCosts}`, { options: { merge_costs: mergeCosts } }, async ($, on) => {
      on("ui.panes", () => ({ value: ORDERING }));
      const ui = await turnsDrawn($, on, 3);
      expect(await chipOf(ui, "agent_turns")).toEqual([" \uf0e7 ", expect.stringMatching(/^ [1-9]\d* \/ [1-9]\d* $/)]);
      expect(await explanationOf(ui, "agent_turns")).toMatch(/^Subagents run \/ their requests: \uf0e7 [1-9]\d* \/ [1-9]\d*\.$/);
      await ui.unmount();
    });

  for (const mergeCosts of [false, true])
    test(`draws no made-up agent_turns chip while the order pane shows and merge_turns is on, nor made-up requests in turns, with merge_costs ${mergeCosts}`, { options: { merge_turns: true, merge_costs: mergeCosts } }, async ($, on) => {
      on("ui.panes", () => ({ value: ORDERING }));
      const ui = await turnsDrawn($, on, 3);
      expect(await chipOf(ui, "agent_turns")).toBeUndefined();
      expect(await chipOf(ui, "turns")).toEqual([" ⏎ ", " 81 / 3 "]);
      await ui.unmount();
    });

  // No response has come in this session: the samples' resets are set from now, so the pace shows with no reading at all.
  test("draws the 5h sample's pace on a gauge while the order pane shows", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("ui.panes", () => ({ value: [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    // The sample is 20% used halfway through the window: r 0.4, 60% of the target unused, 6 of 10 halves.
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("  ███│     ");
    await ui.unmount();
  });

  // A /clear fires no session.start; the mod's hook on the command starts the readings and the tick over.
  test("draws the status row in a session a /clear started", async ($, on) => {
    stubHint(on, START);
    clockOn(on);
    on("command.run", () => ({ text: "" }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("ui.panes", () => ({ value: [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] }));
    await $.command.run({ command: "clear", args: "", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 80 } });
    const ui = await mountHint($);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", key: "context" })).toBeDefined();
    await ui.unmount();
  });

  test("draws the branch's pull request from gh: number, draft, review, comments, conflict and checks", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    // Checks: one passed, one failed, one running, one commit status passed.
    const pr = {
      number: 42,
      url: "https://github.com/o/r/pull/42",
      isDraft: true,
      mergeable: "CONFLICTING",
      reviewDecision: "CHANGES_REQUESTED",
      comments: [{}, {}, {}],
      statusCheckRollup: [
        { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/runs/7" },
        { __typename: "StatusContext", state: "ERROR", targetUrl: "https://ci.example/build/9" },
        { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" },
        { __typename: "StatusContext", state: "SUCCESS" },
      ],
    };
    const out: Record<string, string> = {
      "git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
        "/r/.git\n/r/.git\n/r\nfeat\norigin/feat\n",
      "git symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
      "git rev-list --left-right --count HEAD...origin/feat": "2\t1\n",
      "git remote get-url origin": "git@github.com:o/r.git\n",
      "gh pr view --json number,url,isDraft,mergeable,reviewDecision,statusCheckRollup,comments,state": JSON.stringify(pr),
    };
    const stats: Record<string, FsStat> = { "/r/.git/HEAD": gitFile(START), "/r/.git/logs/HEAD": gitFile(START) };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    statsOn(on, stats);
    on("process.run", (_$, e) => {
      const stdout = out[e.argv.filter((a) => a !== "--no-optional-locks").join(" ")];
      return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });

    // The number links to the PR's page; the branch, a link to its checkout, holds its own text.
    const href = async (to: string) => (await ui.findAll({ type: "Link" })).some((l) => l.props.href === to);
    await caughtUp(on, ui);
    expect(await href("https://github.com/o/r/pull/42")).toBe(true);
    expect(await href("file:///r")).toBe(true);
    // Behind links the remote branch's history; ahead, only local, links nothing. Each failure is a cross of its own,
    // linking its check (a check run's details, a status's target); running and passed are counts on the checks tab.
    expect(await href("https://github.com/o/r/commits/feat")).toBe(true);
    const links = (await ui.findAll({ type: "Link" })).map((l) => [l.props.href, elements(l.children).map((t) => t.children[0]).join("")]);
    expect(links.filter(([href]) => typeof href === "string" && href.startsWith("https://github.com/o/r/"))).toEqual([
      ["https://github.com/o/r/pull/42", "PR #42"],
      ["https://github.com/o/r/commits/feat", "↓1"],
      ["https://github.com/o/r/pull/42/checks", "\uf4441"],
      ["https://github.com/o/r/runs/7", "\uf467"],
      ["https://github.com/o/r/pull/42/checks", "\uf42e2"],
    ]);
    expect(links).toContainEqual(["https://ci.example/build/9", "\uf467"]);
    // Each failed check's cross is red (the review's "changes requested" cross keeps the row's gradient).
    const failures = (await ui.findAll({ type: "Link" })).filter((l) => ["https://github.com/o/r/runs/7", "https://ci.example/build/9"].includes(String(l.props.href)));
    expect(failures.map((l) => elements(l.children)[0]?.props.color)).toEqual(["#ef4444", "#ef4444"]);
    for (const text of ["\uf040", "\uf467", "\uf0e0 3", "\uf071"]) {
      expect(await ui.find({ type: "Box", text })).toBeDefined();
    }
    // Pulled: nothing behind, so no link for it, rather than an empty one the terminal draws as its address. The pull
    // fetched, and moved HEAD, which its reflog records.
    out["git rev-list --left-right --count HEAD...origin/feat"] = "2\t0\n";
    stats["/r/.git/FETCH_HEAD"] = gitFile(START + 1_000);
    stats["/r/.git/logs/HEAD"] = gitFile(START + 1_000, 82);
    await clock.advance(2_000);
    await caughtUp(on, ui);
    expect(await href("https://github.com/o/r/commits/feat")).toBe(false);
    expect((await ui.findAll({ type: "Link" })).every((l) => l.children.length > 0)).toBe(true);
    await ui.unmount();
  });

  // A pull request's number is one colour by state; only an open or a draft one has its glyphs after it: the draft mark,
  // the review's cross, the comments, the conflict and the checks.
  const prStates = [
    { name: "an open", colour: "#facc15", state: "OPEN", draft: false, shown: ["\uf467", "\uf0e0", "\uf071"], hidden: ["\uf040"], checks: true },
    { name: "a draft", colour: "#f0f0f5", state: "OPEN", draft: true, shown: ["\uf040", "\uf467", "\uf0e0", "\uf071"], hidden: [], checks: true },
    { name: "a merged", colour: "#a855f7", state: "MERGED", draft: false, shown: [], hidden: ["\uf040", "\uf467", "\uf0e0", "\uf071"], checks: false },
    { name: "a closed", colour: "#828798", state: "CLOSED", draft: false, shown: [], hidden: ["\uf040", "\uf467", "\uf0e0", "\uf071"], checks: false },
  ];
  for (const { name, colour, state, draft, shown, hidden, checks } of prStates) {
    test(`draws ${name} pull request's number whole in ${colour}, with${checks ? "" : "out"} its glyphs`, async ($, on) => {
      stubHint(on, START);
      clockOn(on);
      const pr = {
        number: 7,
        url: "https://github.com/o/r/pull/7",
        state,
        isDraft: draft,
        mergeable: "CONFLICTING",
        reviewDecision: "CHANGES_REQUESTED",
        comments: [{}, {}],
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      };
      const out: Record<string, string> = {
        "git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
          "/r/.git\n/r/.git\n/r\nfeat\norigin/feat\n",
        "git symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
        "git rev-list --left-right --count HEAD...origin/feat": "0\t0\n",
        "git remote get-url origin": "git@github.com:o/r.git\n",
        "gh pr view --json number,url,isDraft,mergeable,reviewDecision,statusCheckRollup,comments,state": JSON.stringify(pr),
      };
      on("session.start", ($, e) => ({ cwd: e.cwd }));
      on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
      on("session.model", () => ({ value: "claude-opus-5-5" }));
      on("session.root", () => ({ value: "/r" }));
      on("session.cwd", () => ({ value: "/r" }));
      on("fs.exists", () => ({ value: false }));
      on("process.run", (_$, e) => {
        const stdout = out[e.argv.filter((a) => a !== "--no-optional-locks").join(" ")];
        return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
      });

      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
      const ui = await $.ui.mount({
        plugin: "cockpit",
        surface: "terminal",
        component: "AbovePrompt",
        props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
      });

      const link = async () => (await ui.findAll({ type: "Link" })).find((l) => l.props.href === "https://github.com/o/r/pull/7");
      await caughtUp(on, ui);
      const colours = elements((await link())?.children ?? []).map((t) => t.props.color);
      expect(colours.length).toBe("PR #7".length);
      expect(new Set(colours)).toEqual(new Set([colour]));
      const glyphs = (await ui.findAll({ type: "Text" })).map(glyph).join("");
      for (const mark of shown) expect(glyphs).toContain(mark);
      for (const mark of hidden) expect(glyphs).not.toContain(mark);
      const tab = (await ui.findAll({ type: "Link" })).some((l) => l.props.href === "https://github.com/o/r/pull/7/checks");
      expect(tab).toBe(checks);
      await ui.unmount();
    });
  }

  // gh goes over the network: once a minute, but every 10 s while a check is running or queued.
  // Nor at all while no shown part draws what it answers.
  for (const { name, status, calls, options = {} } of [
    { name: "queued checks", status: "QUEUED", calls: 2 },
    { name: "finished checks", status: "COMPLETED", calls: 1 },
    { name: "the pull request's parts hidden", status: "QUEUED", calls: 0, options: { layout: withGit("folders,gap-1,branch,gap-1,worktree,gap-1,sync,gap-1,changes", "pr,review,comments,conflict,checks") } },
    { name: "the git row gone", status: "QUEUED", calls: 0, options: { layout: `prompt;${STATUS};fresh;compact;explain;hidden;${GIT.replaceAll(",gap-1", "")}` } },
    { name: "the pull request in the status row", status: "QUEUED", calls: 2, options: { layout: `folders;prompt;${STATUS},pr,checks;fresh;compact;explain` } },
  ] as { name: string; status: string; calls: number; options?: Record<string, string> }[]) {
    test(`asks gh ${calls} times in 12 s for ${name}`, { options }, async ($, on) => {
      stubHint(on, START);
      const clock = clockOn(on);
      const pr = { number: 7, url: "https://github.com/o/r/pull/7", state: "OPEN", isDraft: false, statusCheckRollup: [{ __typename: "CheckRun", status, conclusion: "" }] };
      const out: Record<string, string> = {
        "git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}":
          "/r/.git\n/r/.git\n/r\nfeat\norigin/feat\n",
        "git symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
        "git rev-list --left-right --count HEAD...origin/feat": "0\t0\n",
        "git remote get-url origin": "git@github.com:o/r.git\n",
        "gh pr view --json number,url,isDraft,mergeable,reviewDecision,statusCheckRollup,comments,state": JSON.stringify(pr),
      };
      let asks = 0;
      let scans = 0;
      on("session.start", ($, e) => ({ cwd: e.cwd }));
      on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
      on("session.model", () => ({ value: "claude-opus-5-5" }));
      on("session.root", () => ({ value: "/r" }));
      on("session.cwd", () => ({ value: "/r" }));
      on("fs.exists", () => ({ value: false }));
      on("process.run", (_$, e) => {
        if (e.argv[0] === "gh") asks++;
        else scans++;
        const stdout = out[e.argv.filter((a) => a !== "--no-optional-locks").join(" ")];
        return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
      });

      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
      await clock.settle();
      for (let i = 0; i < 6; i++) await clock.advance(2_000);
      // git ran, so no ask means one skipped.
      expect(scans).toBeGreaterThan(0);
      expect(asks).toBe(calls);
    });
  }

  // A session in /r, by default on feat, which origin has, its pull request's one check `status`; `head` is what rev-parse
  // prints in place of that. `out` is what each command prints, and `stats` what the git folder's files stat as, for the
  // test to change; `remotes` the remotes listed under the common folder's refs/remotes, which is missing while there is
  // none; `asks` and `scans` count the gh and git calls, `runs` every process run. With `hold`, gh answers only once
  // `release`d. `more` is what further commands print from the session's first scan on.
  async function prSession($: Engine, on: On, status: string, head = "/r/.git\n/r/.git\n/r\nfeat\norigin/feat\n", hold = false, more: Record<string, string> = {}) {
    stubHint(on, START);
    const clock = clockOn(on);
    const pr = { number: 7, url: "https://github.com/o/r/pull/7", state: "OPEN", isDraft: false, statusCheckRollup: [{ __typename: "CheckRun", status, conclusion: "" }] };
    const out: Record<string, string> = {
      "git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}": head,
      "git symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
      "git rev-list --left-right --count HEAD...origin/feat": "0\t0\n",
      "git remote get-url origin": "git@github.com:o/r.git\n",
      "gh pr view --json number,url,isDraft,mergeable,reviewDecision,statusCheckRollup,comments,state": JSON.stringify(pr),
      ...more,
    };
    let asks = 0;
    let scans = 0;
    const held: (() => void)[] = [];
    const stats: Record<string, FsStat> = { "/r/.git/HEAD": gitFile(START), "/r/.git/index": gitFile(START), "/r/.git/logs/HEAD": gitFile(START) };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    // A merge or rebase midway exists as it stats.
    on("fs.exists", (_$, e) => ({ value: e.path in stats }));
    statsOn(on, stats);
    const remotes = ["origin"];
    on("fs.list", (_$, e, next) =>
      e.path === "/r/.git/refs/remotes" && remotes.length > 0 ? { value: remotes.map((name) => ({ name, kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false })) } : next(e),
    );
    let runs = 0;
    on("process.run", (_$, e) => {
      runs++;
      if (e.argv[0] === "gh") asks++;
      else if (e.argv[0] === "git") scans++;
      const stdout = out[e.argv.filter((a) => a !== "--no-optional-locks").join(" ")];
      const value: ProcessRunResult = { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
      return hold && e.argv[0] === "gh" ? new Promise<{ value: ProcessRunResult }>((answer) => held.push(() => answer({ value }))) : { value };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    await clock.settle();
    return {
      clock,
      out,
      stats,
      remotes,
      asks: () => asks,
      scans: () => scans,
      runs: () => runs,
      polls: async (n: number) => {
        for (let i = 0; i < n; i++) await clock.advance(2_000);
      },
      // A gh call still held when the test ends would leave the mod's job for it running into the next test.
      release: () => held.splice(0).forEach((answer) => answer()),
    };
  }

  // The schedule the README states, with nothing in the repository changing: every 10 s while a check is running or
  // queued, once a minute while none is.
  for (const { name, status, seconds, calls } of [
    { name: "queued checks", status: "QUEUED", seconds: 30, calls: 4 },
    { name: "finished checks", status: "COMPLETED", seconds: 120, calls: 3 },
  ]) {
    test(`asks gh ${calls} times in ${seconds} s of unchanged git for ${name}`, async ($, on) => {
      const { polls, asks } = await prSession($, on, status);
      await polls(seconds / 2);
      expect(asks()).toBe(calls);
    });
  }

  // Whether a poll scans does not move the pull request's schedule: a poll that starts no git still asks gh when it is due.
  test("asks gh every 10 s while checks are queued, on polls that start no git", async ($, on) => {
    const { polls, asks, scans } = await prSession($, on, "QUEUED");
    const started = scans();
    expect(asks()).toBe(1);
    await polls(10);
    expect(scans()).toBe(started);
    expect(asks()).toBe(3);
  });

  // Nothing in the checkout changes: polls start no git, until the scan at least every 30 s, which one poll may overrun.
  test("starts no git in 20 s of polls with nothing changed, and scans again by 30 s after the last scan", async ($, on) => {
    const { polls, scans } = await prSession($, on, "COMPLETED");
    const started = scans();
    expect(started).toBeGreaterThan(0);
    await polls(14);
    expect(scans()).toBe(started);
    await polls(2);
    expect(scans()).toBeGreaterThan(started);
  });

  // Listing the remotes and statting the branch's copy under each is no process.
  test("starts no process in 20 s of polls with nothing changed in a repository with two remotes", async ($, on) => {
    const { polls, remotes, runs, stats } = await prSession($, on, "COMPLETED");
    remotes.push("fork");
    stats["/r/.git/refs/remotes/origin/feat"] = gitFile(START);
    stats["/r/.git/refs/remotes/fork/feat"] = gitFile(START);
    await polls(1);
    const started = runs();
    await polls(10);
    expect(runs()).toBe(started);
  });

  // On the default branch, which origin/HEAD names, with an upstream not behind: rev-parse, symbolic-ref, diff, ls-files,
  // remote get-url and rev-list. init.defaultBranch is not asked, as origin names the default.
  test("starts 6 git processes for a scan of the default branch with an upstream not behind", async ($, on) => {
    const { polls, out, scans, stats } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git\n/r\nmain\norigin/main\n");
    out["git rev-list --left-right --count HEAD...origin/main"] = "0\t0\n";
    await polls(2);
    const before = scans();
    stats["/r/.git/index"] = gitFile(START + 4_000, 900);
    await polls(1);
    expect(scans() - before).toBe(6);
  });

  // On another branch, made by `checkout -b` off develop, the first scan reads both reflogs for its base. A scan after it,
  // with HEAD as it was, reads neither: the same 6 as on the default branch.
  test("starts 6 git processes for a later scan of another branch with an upstream not behind and HEAD unchanged", async ($, on) => {
    const { polls, scans, stats, clock } = await prSession($, on, "COMPLETED", undefined, false, {
      "git reflog show feat --format=%gs": "commit: wip\nbranch: Created from HEAD\n",
      "git reflog --format=%gs": "commit: wip\ncheckout: moving from develop to feat\n",
    });
    const ui = await gitRow($);
    await polls(2);
    const before = scans();
    stats["/r/.git/index"] = gitFile(START + 4_000, 900);
    await polls(1);
    expect(scans() - before).toBe(6);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ develop ⎇ feat" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // The base is read again only once HEAD's signature changes: a stage writes the index alone, and the base drawn stays
  // the one read before it; a branch created, renamed or made again changes HEAD or the branch's name.
  test("reads the branch's base again once HEAD changes, and keeps the one read before while HEAD stays", async ($, on) => {
    const { polls, out, stats, clock } = await prSession($, on, "COMPLETED");
    const ui = await gitRow($);
    out["git reflog show feat --format=%gs"] = "branch: Created from refs/heads/develop\n";
    stats["/r/.git/HEAD"] = gitFile(START + 2_000, 30);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ develop ⎇ feat" })).toBeDefined();
    out["git reflog show feat --format=%gs"] = "branch: Created from refs/heads/next\n";
    stats["/r/.git/index"] = gitFile(START + 4_000, 900);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ develop ⎇ feat" })).toBeDefined();
    stats["/r/.git/HEAD"] = gitFile(START + 6_000, 30);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ next ⎇ feat" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // A branch of another name, with HEAD's signature as it was, has a base of its own: a HEAD written with the same size
  // in the same millisecond.
  test("reads the branch's base again once the branch's name changes, with HEAD's signature as it was", async ($, on) => {
    const { polls, out, stats, clock } = await prSession($, on, "COMPLETED");
    const ui = await gitRow($);
    out["git reflog show feat --format=%gs"] = "branch: Created from refs/heads/develop\n";
    stats["/r/.git/HEAD"] = gitFile(START + 2_000, 30);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ develop ⎇ feat" })).toBeDefined();
    out["git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}"] = "/r/.git\n/r/.git\n/r\nfix\n";
    out["git reflog show fix --format=%gs"] = "branch: Created from refs/heads/next\n";
    stats["/r/.git/index"] = gitFile(START + 4_000, 900);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ next ⎇ fix" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // Each file of the checkout's git folder a commit, checkout, stage, fetch, merge or rebase writes: one already there
  // written again, or one missing at the last poll that appears.
  for (const [file, written] of [
    ["HEAD", gitFile(START + 1_000, 30)],
    ["index", gitFile(START + 1_000, 900)],
    ["logs/HEAD", gitFile(START + 1_000, 82)],
    ["FETCH_HEAD", gitFile(START + 1_000)],
    ["MERGE_HEAD", gitFile(START + 1_000)],
    ["rebase-merge", { kind: "dir", size: 0, mtimeMs: START + 1_000, isLink: false }],
    ["rebase-apply", { kind: "dir", size: 0, mtimeMs: START + 1_000, isLink: false }],
  ] as [string, FsStat][]) {
    test(`scans on the next poll once ${file} in the git folder changes`, async ($, on) => {
      const { polls, scans, stats } = await prSession($, on, "COMPLETED");
      await polls(2);
      const before = scans();
      stats[`/r/.git/${file}`] = written;
      await polls(1);
      expect(scans()).toBeGreaterThan(before);
    });
  }

  // Each file of the repository's common git folder a ref update writes, whatever the ref backend: one already there
  // written again, or one missing at the last poll that appears.
  for (const [file, written] of [
    ["config", gitFile(START + 1_000, 380)],
    ["packed-refs", gitFile(START + 1_000, 220)],
    ["reftable/tables.list", gitFile(START + 1_000, 60)],
    ["refs/remotes/origin/HEAD", gitFile(START + 1_000, 32)],
    ["refs/heads/feat", gitFile(START + 1_000)],
  ] as [string, FsStat][]) {
    test(`scans on the next poll once ${file} in the common git folder changes`, async ($, on) => {
      const { polls, scans, stats } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git/worktrees/wt\n/wt\nfeat\norigin/feat\n");
      await polls(2);
      const before = scans();
      stats[`/r/.git/${file}`] = written;
      await polls(1);
      expect(scans()).toBeGreaterThan(before);
    });
  }

  // A branch no remote has counts against the first of origin's main, develop, main and master that exists: each one the
  // scan tried is watched, the one it found written again, or one it found missing that appears.
  for (const { name, found, file, written } of [
    { name: "the default branch it counts against is written", found: "main", file: "refs/remotes/origin/main", written: gitFile(START + 1_000) },
    { name: "a default branch it found missing appears", found: "", file: "refs/remotes/origin/master", written: gitFile(START + 1_000) },
  ]) {
    test(`scans on the next poll once ${name}`, async ($, on) => {
      on("turn.complete", (_$, e) => ({ text: e.answer }));
      const { polls, out, scans, stats, clock } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git\n/r\nfeat\n");
      if (found) {
        out[`git rev-parse --verify origin/${found}`] = "abc\n";
        stats[`/r/.git/refs/remotes/origin/${found}`] = gitFile(START);
      }
      await turnEnds($, clock);
      await polls(2);
      const before = scans();
      stats[`/r/.git/${file}`] = written;
      await polls(1);
      expect(scans()).toBeGreaterThan(before);
    });
  }

  const gitRow = ($: Engine) =>
    $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
  // A turn's end scans whatever the git files say: a test that changes what git prints after the session's first scan
  // ends one to start from that state.
  const turnEnds = async ($: Engine, clock: MockClock) => {
    await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000 });
    await clock.settle();
  };

  // A push -u writes the upstream to config and the branch's copy under refs/remotes, and nothing in the checkout's own
  // git folder. Before it, the branch counts against origin/main; after `push -u origin HEAD~1:feat`, against its own
  // copy, one commit behind it.
  test("scans on the next poll once a push -u writes config and the branch's remote ref, and sync counts against it", async ($, on) => {
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const head = "/r/.git\n/r/.git\n/r\nfeat\n";
    const { polls, out, stats, clock } = await prSession($, on, "COMPLETED", head);
    out["git rev-parse --verify origin/main"] = "abc\n";
    out["git rev-list --left-right --count HEAD...origin/main"] = "2\t0\n";
    stats["/r/.git/config"] = gitFile(START, 300);
    await turnEnds($, clock);
    const ui = await gitRow($);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "↑2?" })).toBeDefined();
    await polls(2);
    out["git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}"] = `${head}origin/feat\n`;
    out["git rev-list --left-right --count HEAD...origin/feat"] = "1\t0\n";
    stats["/r/.git/config"] = gitFile(START + 4_000, 380);
    stats["/r/.git/refs/remotes/origin/feat"] = gitFile(START + 4_000);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "↑1" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // A first push of a branch no remote has, to a second remote never fetched and without -u, writes only the folder
  // refs/remotes/fork and the ref it creates there. The branch then counts against that copy, which
  // `push fork HEAD~1:feat` left one commit behind.
  test("scans on the next poll once a first push to a second remote creates the branch's ref there, and sync counts against it without the ?", async ($, on) => {
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const { polls, out, remotes, stats, clock } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git\n/r\nfeat\n");
    out["git rev-parse --verify origin/main"] = "abc\n";
    out["git rev-list --left-right --count HEAD...origin/main"] = "2\t0\n";
    await turnEnds($, clock);
    const ui = await gitRow($);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "↑2?" })).toBeDefined();
    await polls(2);
    out["git for-each-ref --count=1 --format=%(refname:short) refs/remotes/*/feat"] = "fork/feat\n";
    out["git rev-list --left-right --count HEAD...fork/feat"] = "1\t0\n";
    out["git remote get-url fork"] = "git@github.com:me/r.git\n";
    remotes.push("fork");
    stats["/r/.git/refs/remotes/fork/feat"] = gitFile(START + 4_000);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "↑1" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // A fetch in another worktree of the repository writes the common folder's remote ref, and FETCH_HEAD in that
  // worktree's git folder, not this one's.
  test("scans on the next poll in a linked worktree once a fetch made in another worktree writes the common folder's remote ref", async ($, on) => {
    const { polls, out, stats, clock } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git/worktrees/wt\n/wt\nfeat\norigin/feat\n");
    stats["/r/.git/refs/remotes/origin/feat"] = gitFile(START);
    const ui = await gitRow($);
    await polls(2);
    await caughtUp(on, ui);
    out["git rev-list --left-right --count HEAD...origin/feat"] = "0\t2\n";
    stats["/r/.git/refs/remotes/origin/feat"] = gitFile(START + 4_000);
    stats["/r/.git/FETCH_HEAD"] = gitFile(START + 4_000);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "↓2" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // A fetch from fork, where the branch's upstream is, writes only that remote's ref for it.
  test("scans on the next poll once the ref of an upstream on a remote other than origin changes, and links that remote's history", async ($, on) => {
    const { polls, out, remotes, stats, clock } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git\n/r\nfeat\nfork/feat\n");
    remotes.push("fork");
    out["git rev-list --left-right --count HEAD...fork/feat"] = "0\t0\n";
    out["git remote get-url fork"] = "git@github.com:me/r.git\n";
    stats["/r/.git/refs/remotes/fork/feat"] = gitFile(START);
    const ui = await gitRow($);
    await polls(2);
    await caughtUp(on, ui);
    out["git rev-list --left-right --count HEAD...fork/feat"] = "0\t3\n";
    stats["/r/.git/refs/remotes/fork/feat"] = gitFile(START + 4_000);
    await polls(1);
    await caughtUp(on, ui);
    const links = (await ui.findAll({ type: "Link" })).map((l) => [l.props.href, flat(l)]);
    expect(links).toContainEqual(["https://github.com/me/r/commits/feat", "↓3"]);
    await clock.settle();
    await ui.unmount();
  });

  // An upstream named apart from the branch has no copy under refs/remotes/<remote>/feat: its own ref is watched.
  test("scans on the next poll once the ref of an upstream named apart from the branch changes, and sync counts against it", async ($, on) => {
    const { polls, out, remotes, stats, clock } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git\n/r\nfeat\nfork/other\n");
    remotes.push("fork");
    out["git rev-list --left-right --count HEAD...fork/other"] = "0\t0\n";
    out["git remote get-url fork"] = "git@github.com:me/r.git\n";
    stats["/r/.git/refs/remotes/fork/other"] = gitFile(START);
    const ui = await gitRow($);
    await polls(2);
    await caughtUp(on, ui);
    out["git rev-list --left-right --count HEAD...fork/other"] = "0\t3\n";
    stats["/r/.git/refs/remotes/fork/other"] = gitFile(START + 4_000);
    await polls(1);
    await caughtUp(on, ui);
    const links = (await ui.findAll({ type: "Link" })).map((l) => [l.props.href, flat(l)]);
    expect(links).toContainEqual(["https://github.com/me/r/commits/other", "↓3"]);
    await clock.settle();
    await ui.unmount();
  });

  // A repository with no remote has no refs/remotes folder; `git remote add` writes only config.
  test("scans on the next poll once a remote is added to a repository that had none", async ($, on) => {
    const { polls, remotes, scans, stats } = await prSession($, on, "COMPLETED", "/r/.git\n/r/.git\n/r\nfeat\n");
    remotes.splice(0);
    stats["/r/.git/config"] = gitFile(START, 92);
    await polls(2);
    const before = scans();
    stats["/r/.git/config"] = gitFile(START + 4_000, 180);
    await polls(1);
    expect(scans()).toBeGreaterThan(before);
  });

  // pack-refs moves the loose refs into packed-refs: the refs point where they did, so the row is the same.
  test("scans on the next poll once pack-refs removes the loose refs and rewrites packed-refs, and draws the row as before", async ($, on) => {
    const { polls, scans, stats, clock } = await prSession($, on, "COMPLETED");
    stats["/r/.git/refs/heads/feat"] = gitFile(START);
    stats["/r/.git/refs/remotes/origin/feat"] = gitFile(START);
    stats["/r/.git/packed-refs"] = gitFile(START, 120);
    const ui = await gitRow($);
    await polls(2);
    await caughtUp(on, ui);
    const drawn = rowSpelled((await tagRows(ui))[0]);
    expect(drawn).toContain("⎇ feat");
    const before = scans();
    delete stats["/r/.git/refs/heads/feat"];
    delete stats["/r/.git/refs/remotes/origin/feat"];
    stats["/r/.git/packed-refs"] = gitFile(START + 4_000, 220);
    await polls(1);
    await caughtUp(on, ui);
    expect(scans()).toBeGreaterThan(before);
    expect(rowSpelled((await tagRows(ui))[0])).toEqual(drawn);
    await clock.settle();
    await ui.unmount();
  });

  // A merge that starts writes MERGE_HEAD: the next poll scans, and the row warns of it.
  test("draws the conflict warning on the next poll once MERGE_HEAD appears", async ($, on) => {
    const { polls, stats, clock } = await prSession($, on, "COMPLETED");
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });
    await caughtUp(on, ui);
    await polls(2);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "" })).toBeUndefined();
    stats["/r/.git/MERGE_HEAD"] = gitFile(START + 1_000);
    await polls(1);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "" })).toBeDefined();
    await clock.settle();
    await ui.unmount();
  });

  // A poll that scans because HEAD changed starts the 30 s over, as a turn's end does.
  test("counts the next 30 s from a scan a changed HEAD caused, not from the scan before it", async ($, on) => {
    const { polls, scans, stats } = await prSession($, on, "COMPLETED");
    await polls(9);
    stats["/r/.git/HEAD"] = gitFile(START + 19_000, 30);
    await polls(1);
    const changed = scans();
    // 48 s: past 30 s from the session's start, 28 s from the poll at 20 s.
    await polls(14);
    expect(scans()).toBe(changed);
    await polls(2);
    expect(scans()).toBeGreaterThan(changed);
  });

  // A scan that fails is tried again by the 30 s scan, not on every poll after it.
  test("starts no git in 20 s of polls after a scan that failed", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let gits = 0;
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    statsOn(on, { "/r/.git/HEAD": gitFile(START) });
    // rev-parse finds the repository; every git call after it rejects, and so does the scan.
    on("process.run", (_$, e) => {
      if (e.argv[0] === "git") gits++;
      if (!e.argv.includes("--show-toplevel")) throw new Error("git failed");
      return { value: { exitCode: 0, stdout: "/r/.git\n/r/.git\n/r\nfeat\n", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    await clock.settle();
    const started = gits;
    expect(started).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) await clock.advance(2_000);
    expect(gits).toBe(started);
  });

  // The base's reflog read is the scan's last git call: one that rejects fails the scan before it names the paths to
  // watch, so the polls after it watch only the root and the current folder, not the common folder's config.
  test("starts no git on the next poll after a scan whose reflog read failed, though config changes", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let gits = 0;
    let reflogs = 0;
    const out: Record<string, string> = {
      "rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}": "/r/.git\n/r/.git\n/r\nfeat\n",
      "symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
    };
    const stats: Record<string, FsStat> = { "/r/.git/HEAD": gitFile(START), "/r/.git/config": gitFile(START, 300) };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    statsOn(on, stats);
    on("process.run", (_$, e) => {
      if (e.argv[0] === "git") gits++;
      if (e.argv.includes("reflog")) {
        reflogs++;
        throw new Error("git failed");
      }
      const stdout = out[e.argv.slice(1).filter((a) => a !== "--no-optional-locks").join(" ")];
      return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    await clock.settle();
    expect(reflogs).toBeGreaterThan(0);
    const started = gits;
    stats["/r/.git/config"] = gitFile(START + 1_000, 380);
    await clock.advance(2_000);
    expect(gits).toBe(started);
  });

  // A checkout that lands while a scan runs, after rev-parse read the branch, shows at the next poll.
  test("scans again on the next poll when HEAD is written while a scan runs", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let branch = "feat-a";
    let checkout = false;
    const stats: Record<string, FsStat> = { "/r/.git/HEAD": gitFile(START) };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    statsOn(on, stats);
    on("process.run", (_$, e) => {
      const rev = e.argv.includes("--show-toplevel");
      const stdout = rev ? `/r/.git\n/r/.git\n/r\n${branch}\n` : "";
      if (rev && checkout) {
        checkout = false;
        branch = "feat-b";
        stats["/r/.git/HEAD"] = gitFile(START + 5_000, 30);
      }
      return { value: { exitCode: rev ? 0 : 1, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });
    await caughtUp(on, ui);
    await clock.advance(4_000);
    checkout = true;
    await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000 });
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ feat-a" })).toBeDefined();
    await clock.advance(2_000);
    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "⎇ feat-b" })).toBeDefined();
    await ui.unmount();
  });

  // A turn's end scans whatever the git files say, as Claude's edits touch none, and the 30 s count starts over from it.
  for (const [whose, agentId] of [["the main session's", undefined], ["a subagent's", "a1"]] as const) {
    test(`scans at once when ${whose} turn completes, and counts the next 30 s from that scan`, async ($, on) => {
      on("turn.complete", (_$, e) => ({ text: e.answer }));
      const { polls, scans, clock } = await prSession($, on, "COMPLETED");
      // The session's start scanned at once too.
      expect(scans()).toBeGreaterThan(0);
      await polls(10);
      const before = scans();
      await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000, agentId });
      await clock.settle();
      expect(scans()).toBeGreaterThan(before);
      const ended = scans();
      // 30 s after the session's start, but only 20 s after the turn's end.
      await polls(10);
      expect(scans()).toBe(ended);
      await polls(6);
      expect(scans()).toBeGreaterThan(ended);
    });
  }

  // A branch switched to is asked for its own pull request at once, not a minute after the last branch's.
  test("asks gh for a new branch's pull request on the next poll", async ($, on) => {
    const { polls, asks, out, stats } = await prSession($, on, "COMPLETED");
    await polls(2);
    expect(asks()).toBe(1);
    out["git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}"] =
      "/r/.git\n/r/.git\n/r\nother\norigin/other\n";
    stats["/r/.git/HEAD"] = gitFile(START + 5_000);
    await polls(1);
    expect(asks()).toBe(2);
  });

  // A switch on the poll where the minute runs out asks for the new branch alone, not for the old one first. A turn's
  // end at 10 s moves the 30 s scans to 40 s and 70 s, so only the changed HEAD makes the poll at 60 s scan.
  test("asks gh once when a branch switch meets the end of the minute", async ($, on) => {
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const { polls, asks, out, stats, clock } = await prSession($, on, "COMPLETED");
    await polls(5);
    await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000 });
    await clock.settle();
    await polls(24);
    expect(asks()).toBe(1);
    out["git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}"] =
      "/r/.git\n/r/.git\n/r\nother\norigin/other\n";
    stats["/r/.git/HEAD"] = gitFile(START + 59_000);
    await polls(1);
    expect(asks()).toBe(2);
    await polls(5);
    expect(asks()).toBe(2);
  });

  // The default branch has no pull request of its own, and a branch no remote has cannot have one yet.
  for (const { name, head } of [
    { name: "on the default branch", head: "/r/.git\n/r/.git\n/r\nmain\norigin/main\n" },
    { name: "for a branch no remote has", head: "/r/.git\n/r/.git\n/r\nfeat\n" },
  ]) {
    test(`never asks gh ${name}`, async ($, on) => {
      const { polls, asks, scans } = await prSession($, on, "QUEUED", head);
      await polls(15);
      // git ran, so no ask means one skipped.
      expect(scans()).toBeGreaterThan(0);
      expect(asks()).toBe(0);
    });
  }

  // gh goes over the network and can take seconds to answer; the git row keeps its 2 s polls meanwhile.
  test("draws a pull from the remote while gh has not answered yet", async ($, on) => {
    const { polls, out, stats, clock, release, asks } = await prSession($, on, "COMPLETED", undefined, true);
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });
    const behind = async () => (await ui.findAll({ type: "Link" })).some((l) => l.props.href === "https://github.com/o/r/commits/feat");
    try {
      await caughtUp(on, ui);
      expect(await behind()).toBe(false);
      // The one gh call, still held.
      expect(asks()).toBe(1);
      // A fetch brought the remote's commit, and wrote FETCH_HEAD.
      out["git rev-list --left-right --count HEAD...origin/feat"] = "0\t1\n";
      stats["/r/.git/FETCH_HEAD"] = gitFile(START + 1_000);
      await polls(1);
      await caughtUp(on, ui);
      expect(await behind()).toBe(true);
      expect(asks()).toBe(1);
    } finally {
      release();
      await clock.settle();
      await ui.unmount();
    }
  });

  // The line that closes a turn gets the tokens the turn generated per second in its verb: its output tokens over the
  // seconds, in the status row's units (plain under 1000, K to a tenth, M to a hundredth).
  // `later` moves the engine's clock that many ms between the turn's end and the line's draw.
  const turnLine = async ($: Engine, on: On, props: { word: string; durationMs: number }, turn?: { durationMs: number; usage: TurnUsage }, later = 0) => {
    stubHint(on, START);
    on("ui.render", { component: "TurnDuration" }, ($, e) => $.ui.resolve(e).Text({ children: `${e.props.word} for 7s` }));
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    if (turn) await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", ...turn });
    await clockOn(on).advance(later);
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "TurnDuration", props });
    await caughtUp(on, ui);
    const drawn = (await ui.findAll({ type: "Text" })).map(glyph).join("");
    await ui.unmount();
    return drawn;
  };
  const used = (output: number, others = 0) => ({ input_tokens: others, output_tokens: output, cache_read_input_tokens: others, cache_creation_input_tokens: others, model: "claude-opus-5-5" });
  const RATES: [number, string][] = [[7_000, "1.0K"], [700, "100"], [14_500 * 1_000, "2.07M"], [7_000_000, "1.00M"], [6_999, "999"]];
  for (const [tokens, rate] of RATES) {
    test(`draws ${rate} tok/s in the closing line for ${tokens} output tokens over 7 s`, async ($, on) => {
      const drawn = await turnLine($, on, { word: "Cooked", durationMs: 7_000 }, { durationMs: 7_000, usage: used(tokens) });
      expect(drawn).toBe(`Cooked at ${rate} tok/s for 7s`);
    });
  }

  test("counts only the output tokens: the input, the cache read and the cache write are not tokens generated", async ($, on) => {
    const drawn = await turnLine($, on, { word: "Cooked", durationMs: 7_000 }, { durationMs: 7_000, usage: used(350, 1_000_000) });
    expect(drawn).toBe("Cooked at 50 tok/s for 7s");
  });

  test("draws no rate when the person turned turn_rate off", { options: { turn_rate: false } }, async ($, on) => {
    const drawn = await turnLine($, on, { word: "Cooked", durationMs: 7_000 }, { durationMs: 7_000, usage: used(7_000) });
    expect(drawn).toBe("Cooked for 7s");
  });

  test("gives a closing line of another length none: it is an older turn's", async ($, on) => {
    const drawn = await turnLine($, on, { word: "Cooked", durationMs: 30_000 }, { durationMs: 7_000, usage: used(7_000) });
    expect(drawn).toBe("Cooked for 7s");
  });

  test("gives a closing line drawn 5 s after its turn ended by the engine's clock none: it is an older turn's", async ($, on) => {
    const drawn = await turnLine($, on, { word: "Cooked", durationMs: 7_000 }, { durationMs: 7_000, usage: used(7_000) }, 5_000);
    expect(drawn).toBe("Cooked for 7s");
  });

  test("polls git and the limits every 2 s, so a branch switch and spent usage show without a turn ending", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let branch = "feat-a";
    let used = 0;
    const stats: Record<string, FsStat> = { "/r/.git/HEAD": gitFile(START) };
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [{ kind: "five_hour", percentUsed: used }] },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    statsOn(on, stats);
    on("process.run", (_$, e) => {
      const rev = e.argv.includes("--show-toplevel");
      return {
        value: {
          exitCode: rev ? 0 : 1,
          stdout: rev ? `/r/.git\n/r/.git\n/r\n${branch}\n` : "",
          stderr: "",
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });
    // The bottom half of a 5h cell is lit while its usage is left: all ten at 0% used, none at 100%. The limits are
    // under the prompt, the branch above it.
    const hint = await mountHint($);
    const usageLeft = async () =>
      (await hint.findAll({ type: "Text", text: "▀" })).filter((t) => t.props.backgroundColor !== "#373a48").length;
    const bothCaughtUp = async () => {
      await caughtUp(on, ui);
      await hint.redraw();
    };

    await bothCaughtUp();
    expect(await ui.find({ type: "Box", text: "⎇ feat-a" })).toBeDefined();
    expect(await usageLeft()).toBe(10);

    // The checkout writes HEAD.
    branch = "feat-b";
    stats["/r/.git/HEAD"] = gitFile(START + 1_000, 30);
    used = 100;
    await clock.advance(1_900);
    await bothCaughtUp();
    expect(await ui.find({ type: "Box", text: "⎇ feat-b" })).toBeUndefined();
    await clock.advance(100);
    await bothCaughtUp();
    expect(await ui.find({ type: "Box", text: "⎇ feat-b" })).toBeDefined();
    expect(await usageLeft()).toBe(0);
    await hint.unmount();
    await ui.unmount();
  });

  // A cd changes no git file, yet the folders show the new folder at the next poll.
  test("scans on the next poll once the session's current folder changes, and the folders follow it", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let cwd = "/r";
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: cwd }));
    on("fs.exists", () => ({ value: false }));
    statsOn(on, { "/r/.git/HEAD": gitFile(START), "/r/.git/index": gitFile(START) });
    on("process.run", (_$, e) => {
      const rev = e.argv.includes("--show-toplevel");
      return { value: { exitCode: rev ? 0 : 1, stdout: rev ? "/r/.git\n/r/.git\n/r\nfeat\n" : "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });
    const shown = async () => (await ui.findAll({ type: "Link" })).some((l) => l.props.href === "file:///r/cockpit");
    await caughtUp(on, ui);
    await clock.advance(4_000);
    await caughtUp(on, ui);
    expect(await shown()).toBe(false);
    cwd = "/r/cockpit";
    await clock.advance(2_000);
    await caughtUp(on, ui);
    expect(await shown()).toBe(true);
    await ui.unmount();
  });

  // Outside a repository a poll asks git nothing; only the 30 s check asks whether the folder has become one.
  test("starts at most 2 git processes in 60 s of polls outside a repository", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let gits = 0;
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/work/cc-mods" }));
    on("session.cwd", () => ({ value: "/work/cc-mods" }));
    on("process.run", (_$, e) => {
      if (e.argv[0] === "git") gits++;
      return { value: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository", isStdoutTruncated: false, isStderrTruncated: false } };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/cc-mods" });
    await clock.settle();
    const started = gits;
    for (let i = 0; i < 30; i++) await clock.advance(2_000);
    expect(gits - started).toBeLessThanOrEqual(2);
  });

  test("shows the folder outside a repository, and nothing of git", async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/work/cc-mods" }));
    on("session.cwd", () => ({ value: "/work/cc-mods" }));
    on("process.run", () => ({
      value: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository", isStdoutTruncated: false, isStderrTruncated: false },
    }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/cc-mods" });
    const ui = await $.ui.mount({
      plugin: "cockpit",
      surface: "terminal",
      component: "AbovePrompt",
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE },
    });

    await caughtUp(on, ui);
    expect(await ui.find({ type: "Box", text: "cc-mods" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "⎇" })).toBeUndefined();
    expect(rowSpelled((await tagRows(ui))[0])).toEqual(["cc-mods"]);
    await ui.unmount();
  });

  test("colours the model by family, Mythos bold", async ($, on) => {
    stubHint(on, START);
    // A held clock draws no frames, so the sweep stays at its start: a name's first glyph shows its window's first colour.
    clockOn(on);
    let model = "";
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: model }));

    const cases = [
      ["claude-haiku-5-5", "Haiku 5.5", "#22d3d8", undefined],
      ["claude-sonnet-5-5", "Sonnet 5.5", "#41bce9", undefined],
      ["claude-opus-5-5", "Opus 5.5", "#60a5fa", undefined],
      ["claude-fable-5-1", "Fable 5.1", "#a855f7", undefined],
      ["claude-mythos-5", "Mythos 5", "#a855f7", true],
    ] as const;
    for (const [id, name, first, bold] of cases) {
      model = id;
      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
      const ui = await mountHint($);
      expect(await ui.find({ text: name })).toBeDefined();
      const glyph = await ui.find({ type: "Text", text: name[0] });
      expect(glyph?.props.color).toBe(first);
      expect(glyph?.props.bold).toBe(bold);
      await ui.unmount();
    }
  });

  test("shows a model switch within a frame, before any turn ends", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    let model = "claude-haiku-5-5";
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: model }));

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    expect(await ui.find({ text: "Haiku 5.5" })).toBeDefined();

    model = "claude-fable-5-1";
    await clock.advance(100);
    expect(await ui.find({ text: "Fable 5.1" })).toBeDefined();
    await ui.unmount();
  });

  // A copy of the module loaded later writes the load key its own way; this copy's tick reads it the next frame and stops.
  // The test stands in for that copy, answering the key once it has loaded. Each frame reads the model once.
  test("stops the tick once a copy of the module loaded later holds the load key", async ($, on) => {
    const clock = clockOn(on, START);
    let reloaded = false;
    let reads = 0;
    on("state.get", { plugin: "cockpit", key: "load" }, ($, e, next) => (reloaded ? { value: { value: -1, version: 2 } } : next(e)));
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => {
      reads++;
      return { value: "claude-opus-5-5" };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const started = reads;
    await clock.advance(300);
    expect(reads - started).toBe(3);
    reloaded = true;
    await clock.advance(100);
    const stopped = reads;
    await clock.advance(500);
    expect(reads).toBe(stopped);
  });

  // Nothing the row reads changes between the frames: only the tick draws it again, and the model's sweep moves on with each.
  // The model is written once: written again each frame, the same, it would draw the row again too.
  test("draws the status row again every tick", async ($, on) => {
    stubHint(on, START);
    const clock = clockOn(on);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    let modelWritten = false;
    on("state.set", { plugin: "cockpit", key: "model" }, ($, e, next) => {
      if (modelWritten) return { value: { isSet: true, version: 1 } };
      modelWritten = true;
      return next(e);
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const firstGlyph = async () => (await ui.find({ type: "Text", text: "O" }))?.props.color;
    const colors = [await firstGlyph()];
    for (let i = 0; i < 2; i++) {
      await clock.advance(100);
      colors.push(await firstGlyph());
    }
    expect(new Set(colors).size).toBe(3);
    await ui.unmount();
  });

  // The order pane: a drag in a Client of the pane posts the new order; the mod writes the /config options it changed.
  const configRow = (field: string, value: ConfigValue): ConfigRow => ({
    key: `cockpit.${field}`,
    label: field,
    kind: typeof value === "boolean" ? "boolean" : "text",
    value,
    provider: { plugin: "cockpit", tier: "user" },
    isLocked: false,
  });
  // The layout row is hidden, so the list leaves it out.
  const ROWS = ["fresh_start", "compact_hint", "explain_row"].map((field) => configRow(field, true));

  test("hides the layout row in /config, and no other", async ($, on) => {
    clockOn(on, START);
    // The engine beneath answers each row as it is.
    on("config.describe", (_$, e) => ({ label: e.label, description: e.description, isHidden: e.isHidden }));
    const describe = (field: string, plugin = "cockpit@cc-mods") => $.config.describe({ key: `${plugin}.${field}`, label: field, isHidden: false, provider: { plugin, tier: "user" } });
    expect(await describe("layout")).toMatchObject({ isHidden: true });
    expect(await describe("merge_costs")).toMatchObject({ isHidden: false });
    expect(await describe("layout", "otherplugin")).toMatchObject({ isHidden: false });
  });
  async function dragIn(on: On, $: Engine, options: Record<string, unknown>, list: string, from: number, to: number): Promise<[string, unknown][]> {
    clockOn(on, START);
    const written: [string, unknown][] = [];
    on("config.list", () => ({ value: ROWS }));
    on("config.set", (_$, e) => {
      written.push([e.key.replace("cockpit.", ""), e.value]);
      return { value: e.value };
    });
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    await ui.pointer({ type: "down", x: 2, y: from, button: "left", in: list });
    await ui.pointer({ type: "move", x: 2, y: to, button: "left", in: list });
    await ui.pointer({ type: "up", x: 2, y: to, button: "left", in: list });
    await ui.unmount();
    return written;
  }
  // The rows pinned with no gaps, so each tag takes one row of its list. The lines: row-1 (git), ── prompt ──, row-2
  // (status), fresh, compact, explain, ── hidden ── (6), spacer, new row. The tags: ── row 1 ── (0), folders .. changes
  // (1-10), ── row 2 ── (11), model .. agent_cache_hits (12-23), ── hidden ── (24), spacer, gap-1, gap-2, gap-3 (25-28).
  const GIT_TAGS = "folders,branch,worktree,pr,review,comments,sync,conflict,checks,changes";
  const STATUS_TAGS = "model,limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits";
  const pinned = (git = GIT_TAGS, status = STATUS_TAGS, hidden = "") => `${git};prompt;${status};fresh;compact;explain${hidden ? `;hidden;${hidden}` : ""}`;
  const PINNED = { layout: pinned() };

  test("dragging a row below the prompt marker moves it under the prompt", { options: PINNED }, async ($, on) => {
    // row 1 dropped on row 2's line goes below the prompt, after row 2.
    expect(await dragIn(on, $, PINNED, "lines", 0, 2)).toEqual([["layout", `prompt;${STATUS_TAGS};${GIT_TAGS};fresh;compact;explain`]]);
  });

  test("dragging a tag into the hidden zone switches it off and keeps the order of the rest", { options: PINNED }, async ($, on) => {
    // The model tag dropped on the hidden marker's line.
    expect(await dragIn(on, $, PINNED, "tags", 12, 24)).toEqual([["layout", pinned(GIT_TAGS, "limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits", "model")]]);
  });

  test("dragging a hidden tag out turns it back on", { options: { layout: pinned(GIT_TAGS, "limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits", "model") } }, async ($, on) => {
    // 7d .. agent_cache_hits 12-22, ── hidden ── 23, the spacer and gaps 24-27, model 28: dropped on the 7d limit's line.
    expect(await dragIn(on, $, PINNED, "tags", 28, 12)).toEqual([["layout", pinned()]]);
  });

  test("dragging a tag under another row's marker moves it into that row", { options: PINNED }, async ($, on) => {
    // The folders dropped on the 7d limit's line, after the model.
    expect(await dragIn(on, $, PINNED, "tags", 1, 12)).toEqual([["layout", pinned("branch,worktree,pr,review,comments,sync,conflict,checks,changes", `model,folders,limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits`)]]);
  });

  test("dragging the new row out of hidden reserves an empty row", { options: PINNED }, async ($, on) => {
    // The new row (8) dropped on the prompt marker's line, under row 1.
    expect(await dragIn(on, $, PINNED, "lines", 8, 1)).toEqual([["layout", `${GIT_TAGS};;prompt;${STATUS_TAGS};fresh;compact;explain`]]);
  });

  test("a tag dropped under an empty row's marker fills it", { options: { layout: `${GIT_TAGS};;prompt;${STATUS_TAGS};fresh;compact;explain` } }, async ($, on) => {
    // ── row 2 ── (11) has nothing under it, ── row 3 ── is 12, the model 13: dropped on row 3's marker, under row 2.
    expect(await dragIn(on, $, PINNED, "tags", 13, 12)).toEqual([["layout", `${GIT_TAGS};model;prompt;limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits;fresh;compact;explain`]]);
  });

  test("dragging a row into the hidden zone takes it away and hides its tags", { options: PINNED }, async ($, on) => {
    expect(await dragIn(on, $, PINNED, "lines", 2, 6)).toEqual([["layout", `${GIT_TAGS};prompt;fresh;compact;explain;hidden;${STATUS_TAGS}`]]);
  });

  test("dragging the explanation line above the prompt marker puts it above the prompt", { options: PINNED }, async ($, on) => {
    expect(await dragIn(on, $, PINNED, "lines", 5, 0)).toEqual([["layout", `explain;${GIT_TAGS};prompt;${STATUS_TAGS};fresh;compact`]]);
  });

  // Spacers: one waits under each list's hidden marker; dragged out it stays where it is dropped and another waits in
  // its place, and dropped under the marker it is gone.
  test("dragging the spare spacer out of hidden adds a spacer to the row", { options: PINNED }, async ($, on) => {
    // The spacer (25) dropped on the 7d limit's line, after the model.
    expect(await dragIn(on, $, PINNED, "tags", 25, 13)).toEqual([["layout", pinned(GIT_TAGS, "model,spacer,limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits")]]);
  });

  test("dragging a gap out of hidden adds it to the row", { options: PINNED }, async ($, on) => {
    // gap-2 (27) dropped on the 7d limit's line, after the model.
    expect(await dragIn(on, $, PINNED, "tags", 27, 13)).toEqual([["layout", pinned(GIT_TAGS, "model,gap-2,limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits")]]);
  });

  const SPACED = { layout: pinned(GIT_TAGS, "model,spacer,limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits") };
  test("a second spacer is there to drag out once one is", { options: SPACED }, async ($, on) => {
    // model, spacer, 7d .. agent_cache_hits (14-24), ── hidden ── 25, the spare spacer 26: dropped beside the first.
    expect(await dragIn(on, $, SPACED, "tags", 26, 13)).toEqual([["layout", pinned(GIT_TAGS, "model,spacer,spacer,limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,agents,cache,cache_hits,agent_cache_hits")]]);
  });

  test("dragging a spacer into hidden takes it away", { options: SPACED }, async ($, on) => {
    expect(await dragIn(on, $, SPACED, "tags", 13, 25)).toEqual([["layout", pinned()]]);
  });

  test("a spacer among the lines keeps its side of the prompt", { options: PINNED }, async ($, on) => {
    // The spacer (7) dropped on the prompt marker's line, above it, under row 1.
    expect(await dragIn(on, $, PINNED, "lines", 7, 1)).toEqual([["layout", `${GIT_TAGS};spacer;prompt;${STATUS_TAGS};fresh;compact;explain`]]);
  });

  test("dragging a git part into the hidden zone switches it off", { options: PINNED }, async ($, on) => {
    // The review dropped on the hidden marker's line.
    expect(await dragIn(on, $, PINNED, "tags", 5, 24)).toEqual([["layout", pinned("folders,branch,worktree,pr,comments,sync,conflict,checks,changes", STATUS_TAGS, "review")]]);
  });

  // An offer dropped under hidden keeps its place last in the layout, so only its toggle is written.
  test("dragging the explanation line into the hidden zone writes explain_row false", { options: PINNED }, async ($, on) => {
    expect(await dragIn(on, $, PINNED, "lines", 5, 6)).toEqual([["explain_row", false]]);
  });

  // Switched off, the explanation line is listed after hidden (8): dropped on the hidden marker's line, it is above it.
  test("dragging the explanation line back out of the hidden zone writes explain_row true", { options: { ...PINNED, explain_row: false } }, async ($, on) => {
    expect(await dragIn(on, $, PINNED, "lines", 8, 5)).toEqual([["explain_row", true]]);
  });

  test("a drop that changes nothing writes nothing", { options: PINNED }, async ($, on) => {
    expect(await dragIn(on, $, PINNED, "lines", 0, 0)).toEqual([]);
  });

  // A refused write answers each drop with the list as saved, so the list drops the order dragged into it, the second
  // time as the first: the engine's clock does not move between them.
  test("draws the saved order again after each of two refused drops", { options: PINNED }, async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: ROWS }));
    on("config.set", () => ({ deny: "managed by your organization" }));
    on("ui.toast", () => ({ value: undefined }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    const tags = async () => (await ui.findAll({ type: "Text", in: "tags" })).map((t) => flat(t));
    const saved = await tags();
    for (let i = 0; i < 2; i++) {
      // The model dropped on the hidden marker's line.
      await ui.pointer({ type: "down", x: 2, y: 12, button: "left", in: "tags" });
      await ui.pointer({ type: "move", x: 2, y: 24, button: "left", in: "tags" });
      await ui.pointer({ type: "up", x: 2, y: 24, button: "left", in: "tags" });
      expect(await tags()).toEqual(saved);
    }
    await ui.unmount();
  });

  // An accepted drop draws both lists again: a new row dragged out in the lines puts its marker in the tags, the second
  // time as the first, though a press gave the tags list an order of its own each time and the engine's clock does not move.
  test("draws the other list again after each of two accepted drops", { options: PINNED }, async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: ROWS }));
    on("config.set", (_$, e) => ({ value: e.value }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    const drag = async (list: string, from: number, to: number) => {
      await ui.pointer({ type: "down", x: 2, y: from, button: "left", in: list });
      await ui.pointer({ type: "move", x: 2, y: to, button: "left", in: list });
      await ui.pointer({ type: "up", x: 2, y: to, button: "left", in: list });
    };
    // The new row (8) dropped on the prompt marker's line (1), under row 1; then, a line further down each, again.
    for (const [from, to, marker] of [[8, 1, "━━ row 3 ━━"], [9, 2, "━━ row 4 ━━"]] as const) {
      await drag("tags", 1, 1);
      await drag("lines", from, to);
      await caughtUp(on, ui);
      expect((await ui.findAll({ type: "Text", in: "tags" })).map((t) => flat(t))).toContain(marker);
    }
    await ui.unmount();
  });

  test("the order pane lists the lines around the prompt marker and each row's tags under its marker, hidden ones after theirs", { options: { layout: "cache,model,limit_5h,context,turns,tokens;changes,spacer,folders,branch,worktree,pr,review,comments,sync,checks;prompt;fresh;compact;explain;hidden;limit_7d,conflict", compact_hint: false } }, async ($, on) => {
    clockOn(on, START);
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    // What the pane hands each list's Client: the items, in the order they are drawn.
    const clientProps = async (key: string) => (await ui.find({ type: "Client", key }))?.props.props;
    expect(await clientProps("lines")).toMatchObject({ items: ["row-1", "row-2", "prompt", "fresh", "explain", "hidden", "spacer", "row", "compact"], fixed: ["prompt", "hidden"], labels: { "row-1": "▤ row 1: cache, cache hits, subagents' cache hits and 8 more" } });
    expect(await clientProps("tags")).toMatchObject({
      items: ["row-1", "cache", "cache_hits", "agent_cache_hits", "model", "limit_5h", "credits", "context", "turns", "agent_turns", "tokens", "agents", "row-2", "changes", "spacer", "folders", "branch", "worktree", "pr", "review", "comments", "sync", "checks", "hidden", "spacer", "gap-1", "gap-2", "gap-3", "limit_7d", "conflict"],
      fixed: ["row-1", "row-2", "hidden"],
      labels: { "row-2": "━━ row 2 ━━", credits: "usage credits" },
    });
    // Each list as wide as the pane, so its labels wrap inside it.
    expect((await ui.findAll({ type: "Client" })).map((c) => c.props.width)).toEqual(["100%", "100%"]);
    await ui.unmount();
  });

  test("the order pane's text says the explanation line holds the run-out warning", async ($, on) => {
    clockOn(on, START);
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    expect(await ui.find({ type: "Text", text: /The explanation line .*run-out warning/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /forecast/ })).toBeUndefined();
    await ui.unmount();
  });

  // The turns, the costs and the cache hits as the row draws them: unmerged, the main session's and the subagents' tag;
  // merged, one tag for them all.
  for (const [option, merged, names, items, labels] of [
    ["merge_turns", false, ["turns", "agent_turns"], ["turns", "agent_turns"], { turns: "turns", agent_turns: "subagents' turns" }],
    ["merge_turns", true, ["turns", "agent_turns"], ["turns"], { turns: "total turns" }],
    ["merge_costs", false, ["tokens", "agents"], ["tokens", "agents"], { tokens: "main session costs", agents: "subagent costs" }],
    ["merge_costs", true, ["tokens", "agents"], ["tokens"], { tokens: "total costs" }],
    ["merge_cache_hits", false, ["cache_hits", "agent_cache_hits"], ["cache_hits", "agent_cache_hits"], { cache_hits: "cache hits", agent_cache_hits: "subagents' cache hits" }],
    ["merge_cache_hits", true, ["cache_hits", "agent_cache_hits"], ["cache_hits"], { cache_hits: "total cache hits" }],
  ] as const) {
    test(`the order pane lists ${items.join(" and ")} of ${names.join(" and ")} with ${option} ${merged}`, { options: { ...PINNED, [option]: merged } }, async ($, on) => {
      clockOn(on, START);
      const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
      const tags = (await ui.find({ type: "Client", key: "tags" }))?.props.props;
      expect(tags).toMatchObject({ labels });
      const listed: unknown[] = typeof tags === "object" && tags !== null && "items" in tags && Array.isArray(tags.items) ? tags.items : [];
      expect(listed.filter((name) => names.some((n) => n === name))).toEqual(items);
      await ui.unmount();
    });
  }

  // Merged, the subagents' tag is not in the list, so a drop leaves it out of the layout, which puts it back after the costs.
  test("a drop with the costs merged writes the layout without the subagents' tag", { options: { ...PINNED, merge_costs: true } }, async ($, on) => {
    // model .. agent_cache_hits without agents (12-22), ── hidden ── 23: the model dropped there.
    expect(await dragIn(on, $, PINNED, "tags", 12, 23)).toEqual([["layout", pinned(GIT_TAGS, "limit_7d,limit_5h,credits,context,turns,agent_turns,tokens,cache,cache_hits,agent_cache_hits", "model")]]);
  });

  // A tag left out goes after the one before it in the default order, the first one first in the first row; a prompt
  // left out goes after the first row, an offer left out last.
  for (const [layout, lines, tags] of [
    ["branch,model;prompt;fresh", ["row-1", "prompt", "fresh", "compact", "explain"], ["row-1", ...GIT_TAGS.split(","), ...STATUS_TAGS.split(",")]],
    ["model;cache", ["row-1", "prompt", "row-2", "fresh", "compact", "explain"], ["row-1", ...GIT_TAGS.split(","), ...STATUS_TAGS.split(",").slice(0, -3), "row-2", "cache", "cache_hits", "agent_cache_hits"]],
  ] as const) {
    test(`the order pane fills in what the layout ${layout} leaves out`, { options: { layout } }, async ($, on) => {
      clockOn(on, START);
      const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
      const clientProps = async (key: string) => (await ui.find({ type: "Client", key }))?.props.props;
      expect(await clientProps("lines")).toMatchObject({ items: [...lines, "hidden", "spacer", "row"] });
      expect(await clientProps("tags")).toMatchObject({ items: [...tags, "hidden", "spacer", "gap-1", "gap-2", "gap-3"] });
      await ui.unmount();
    });
  }

  // The spacers around a blank explanation line do not meet: it takes its line as a row does.
  test("draws a blank explanation line as a line of its own between two spacers", { options: { layout: `${GIT};prompt;${STATUS};fresh;compact;spacer;explain;spacer` } }, async ($, on) => {
    stubHint(on, START);
    const below = await mountHint($);
    const drawn = await below.drawn();
    const lines = leaves(isDrawn(drawn) ? drawn.children : []);
    expect(lines.slice(-3).map((line) => (line.props.key === "explain" ? "explain" : line.props.height === 1 ? "_" : flat(line)))).toEqual(["_", "explain", "_"]);
    // One row, as wide as the window.
    expect(lines.at(-2)?.props).toMatchObject({ width: "100%", height: 1 });
    expect(lines.at(-2)?.props.minHeight).toBeUndefined();
    await below.unmount();
  });

  // A row of nothing but a gap draws nothing.
  test("draws a spacer among the lines as a blank line on its side of the prompt, spacers that meet as one", { options: { layout: `spacer;${GIT};gap-1;spacer;prompt;spacer;spacer;${STATUS};fresh;compact;explain` } }, async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 1_000, window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/work" }));
    on("session.cwd", () => ({ value: "/work" }));
    // Outside a repository the git row holds the folder alone.
    on("process.run", () => ({ value: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository", isStdoutTruncated: false, isStderrTruncated: false } }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const above = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    const below = await mountHint($);
    // A line spelled: a blank one as "_", a row as "row", the explanation line as "explain".
    const lines = (drawn: unknown) =>
      leaves(isDrawn(drawn) ? drawn.children : []).map((line) => (line.props.key === "explain" ? "explain" : line.props.height === 1 ? "_" : line.props.flexWrap === "wrap" ? "row" : flat(line)));
    await caughtUp(on, above);
    await below.redraw();
    expect(lines(modRow(await above.drawn()))).toEqual(["_", "row", "_"]);
    // Under the engine's hint line, the two spacers as one blank line.
    expect(lines(await below.drawn()).slice(-4)).not.toEqual(["_", "_", "row", "explain"]);
    expect(lines(await below.drawn()).slice(-3)).toEqual(["_", "row", "explain"]);
    await above.unmount();
    await below.unmount();
  });

  // A part with nothing to show (no worktree here) folds with the gaps beside it against a spacer.
  for (const [order, spelled] of [
    ["changes,spacer,folders,spacer,branch", ["+3 -1 ~1", "<1", "r", "<1", "main"]],
    ["folders,gap-1,branch,gap-1,worktree,spacer,changes", ["r", "_1", "main", "<1", "+3 -1 ~1"]],
  ] as const)
  test(`draws the git row's parts in the layout's ${order} with its spacers and gaps, a hidden part left out`, { options: { layout: withGit(order, "sync") } }, async ($, on) => {
    stubHint(on, START);
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    on("session.root", () => ({ value: "/r" }));
    on("session.cwd", () => ({ value: "/r" }));
    on("fs.exists", () => ({ value: false }));
    const out: Record<string, string> = {
      "rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel --abbrev-ref HEAD --abbrev-ref @{upstream}": "/r/.git\n/r/.git\n/r\nmain\norigin/main\n",
      "symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
      "rev-list --left-right --count HEAD...origin/main": "2\t0\n",
      "diff --numstat HEAD": "3\t1\ta.ts\n",
    };
    on("process.run", (_$, e) => {
      const stdout = out[e.argv.slice(1).filter((a) => a !== "--no-optional-locks").join(" ")];
      return { value: { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/r" });
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, ...SITE } });
    await caughtUp(on, ui);
    // The commits ahead (↑2) are hidden.
    expect(rowSpelled((await tagRows(ui))[0])).toEqual(spelled);
    await ui.unmount();
  });

  test("wraps a label in a narrow order pane, and a press on its second line picks it", { options: PINNED }, async ($, on) => {
    clockOn(on, START);
    const written: [string, unknown][] = [];
    on("config.list", () => ({ value: ROWS }));
    on("config.set", (_$, e) => {
      written.push([e.key.replace("cockpit.", ""), e.value]);
      return { value: e.value };
    });
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 16, placement: "dock", ...SITE } });
    await ui.resize({ columns: 16, rows: 30, in: "tags" });
    const lines = (await ui.findAll({ type: "Text", in: "tags" })).map((t) => flat(t));
    // "commits ahead and behind" in 14 columns after its handle: two lines, each cut at the edge, never wrapped again.
    expect(lines.slice(7, 9)).toEqual(["≡ commits ahead", "  and behind"]);
    expect((await ui.findAll({ type: "Text", in: "tags" })).every((t) => t.props.wrap === "truncate-end")).toBe(true);
    // Its second line pressed and dropped on the hidden marker's first line (row 1's marker 0, folders to comments a
    // line each, 1-6, ahead and behind 7-8, conflict to changes 9-11, row 2's marker 12, model to the subagents' cache
    // hits 13-27 with the subagents' turns, the main session's costs and the subagents' cache hits on two lines each, the
    // hidden marker from 28): ahead and behind is switched off.
    await ui.pointer({ type: "down", x: 3, y: 8, button: "left", in: "tags" });
    await ui.pointer({ type: "move", x: 3, y: 28, button: "left", in: "tags" });
    await ui.pointer({ type: "up", x: 3, y: 28, button: "left", in: "tags" });
    await ui.unmount();
    expect(written).toEqual([["layout", pinned("folders,branch,worktree,pr,review,comments,conflict,checks,changes", STATUS_TAGS, "sync")]]);
  });

  // The colours: the colors option's overrides, and with the gradients option off one colour per gradient.
  async function barsOf($: Engine, on: On, tokens: number) {
    stubHint(on, START);
    const now = clockOn(on).now();
    on("session.start", ($, e) => ({ cwd: e.cwd }));
    on("session.usage", () => ({
      value: { startedAt: 0, context: { tokens, window: 1_000_000 }, rateLimits: [{ kind: "five_hour", percentUsed: 40, resetsAt: new Date(now + 10_560_000).toISOString() }] },
    }));
    on("session.model", () => ({ value: "claude-opus-5-5" }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const ui = await mountHint($);
    const limit = must(await ui.find({ type: "Box", key: "five_hour" }), "the 5h bar");
    const context = must(await ui.find({ type: "Box", key: "context" }), "the context bar");
    // A cell's bottom half, its background: the usage left, or the context window left.
    const colours = (cells: readonly unknown[]) => elements(cells).map(({ props }) => props.backgroundColor);
    await ui.unmount();
    return { badge: elements(limit.children)[0]?.props, cells: colours(limit.children.slice(1)), context: elements(context.children)[0]?.props, contextCells: colours(context.children.slice(1)) };
  }

  test("draws the colors option's colours, a gradient from one to the other", { options: { colors: "limit.5h.from=#112233, limit.5h.to=#FFFFFF,context.low=0000ff,pr.nope=#123456,turns.from=red" } }, async ($, on) => {
    const { badge, cells, context } = await barsOf($, on, 1_000);
    expect(badge).toMatchObject({ backgroundColor: "#ffffff", color: "#000000" });
    // 40% used of 10 cells: the first 6 lit, from the light end towards the dark.
    expect(cells[0]).toBe("#112233");
    expect(cells[1]).not.toBe("#112233");
    // 0% used, the badge on the context bar's first colour.
    expect(context).toMatchObject({ backgroundColor: "#0000ff" });
  });

  test("with gradients off draws each gradient in its first colour and the context bar in bands", { options: { gradients: false, colors: "limit.5h.from=#112233,limit.5h.to=#ffffff" } }, async ($, on) => {
    const { badge, cells, contextCells } = await barsOf($, on, 1_000);
    expect(badge).toMatchObject({ backgroundColor: "#112233" });
    expect(cells.slice(0, 6)).toEqual(Array(6).fill("#112233"));
    // Cell by cell from 90% down to 0%: red to 75%, yellow to 25%, green below, the default context colours.
    expect(contextCells).toEqual(["#ef4444", "#ef4444", "#facc15", "#facc15", "#facc15", "#facc15", "#facc15", "#22c55e", "#22c55e", "#22c55e"]);
  });

  async function colorsPane($: Engine, on: On, options: Record<string, unknown>, act: (ui: Mounted<"terminal", "Pane">) => Promise<void>) {
    clockOn(on, START);
    const written: [string, unknown][] = [];
    const toasts: string[] = [];
    // Another plugin's colors row comes first: the write still goes to the mod's own.
    const other: ConfigRow = { ...configRow("colors", ""), key: "otherplugin.colors", provider: { plugin: "otherplugin", tier: "user" } };
    on("config.list", () => ({ value: [other, configRow("colors", typeof options.colors === "string" ? options.colors : ""), configRow("gradients", options.gradients !== false)] }));
    on("config.set", (_$, e) => {
      written.push([e.key.replace("cockpit.", ""), e.value]);
      return { value: e.value };
    });
    on("ui.toast", (_$, e) => {
      toasts.push(e.text);
      return { value: undefined };
    });
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    await act(ui);
    await ui.unmount();
    return { written, toasts };
  }

  test("a colour typed in the colours pane joins the colors option", { options: { colors: "pr.open=#000000" } }, async ($, on) => {
    const { written } = await colorsPane($, on, { colors: "pr.open=#000000" }, async (ui) => {
      await ui.input({ key: "turns.to", text: " #ABCDEF " });
    });
    expect(written).toEqual([["colors", "pr.open=#000000,turns.to=#abcdef"]]);
  });

  test("a colour typed in the colours pane writes a saved credits.spent back as credits.from", { options: { colors: "credits.spent=#112233" } }, async ($, on) => {
    const { written } = await colorsPane($, on, { colors: "credits.spent=#112233" }, async (ui) => {
      await ui.input({ key: "turns.to", text: "#abcdef" });
    });
    expect(written).toEqual([["colors", "credits.from=#112233,turns.to=#abcdef"]]);
  });

  test("a colour typed in the colours pane writes the colors option without a hits.low or agent_hits.low saved before", { options: { colors: "hits.low=#0000ff,pr.open=#000000,agent_hits.low=#0000ff" } }, async ($, on) => {
    const { written } = await colorsPane($, on, { colors: "hits.low=#0000ff,pr.open=#000000,agent_hits.low=#0000ff" }, async (ui) => {
      await ui.input({ key: "turns.to", text: "#abcdef" });
    });
    expect(written).toEqual([["colors", "pr.open=#000000,turns.to=#abcdef"]]);
  });

  test("keeps a colour's swatch and field whole in a narrow pane, its label wrapping between them", async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: [] }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 24, placement: "dock", ...SITE } });
    const boxes = await ui.findAll({ type: "Box" });
    // A field is a leaf with no children of its own, so the children are read by their props alone.
    const hasProps = (node: unknown): node is FoundElement => typeof node === "object" && node !== null && "props" in node;
    const holding = (pick: (b: FoundElement) => boolean) => boxes.find((b) => b.props.flexShrink === 0 && b.children.filter(hasProps).some(pick));
    must(holding((c) => c.props.key === "pr.open"), "the pr.open field, unshrinking");
    must(holding((c) => flat(c) === "██"), "a swatch, unshrinking");
    must(holding((c) => c.props.key === "gradients"), "the gradients button, unshrinking");
    // The label is text of its own, not the field's: it wraps where the field cannot.
    expect((await ui.find({ type: "Input", key: "pr.open" }))?.props.label).toBeUndefined();
    expect(await ui.find({ type: "Text", text: "a failed check's cross" })).toBeDefined();
    await ui.unmount();
  });

  test("lists the seven pace colours under Limit pace in the colours pane, with their defaults", async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: [] }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    const lines = await colourLines(ui, false);
    const at = lines.indexOf("Limit pace");
    expect(lines.slice(at, at + 8)).toEqual(["Limit pace", "pace.under=#94a3b8", "pace.over.from=#fbbf24", "pace.over.to=#ef4444", "pace.spare=#60a5fa", "pace.severe=#991b1b", "pace.par=#e5e7eb", "pace.none=#6b7280"]);
    await ui.unmount();
  });

  test("names the styles each pace colour serves in the colours pane: under pace gauge and notch, spare and deep red lanes", async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: [] }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    expect(await ui.find({ type: "Text", text: "gauge and notch: under pace" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "lanes: token cells spare under pace, where spending is welcome" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "lanes: the time lane, when more cells are over pace than the token lane holds" })).toBeDefined();
    await ui.unmount();
  });

  test("draws under-pace cells in the colors option's pace.under", { options: { limit_style: "gauge", limit_7d_length: 10, colors: "pace.under=#112233" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 10, 0.6)]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "seven_day")).colors.slice(1, 5)).toEqual(Array(4).fill("#112233"));
    await ui.unmount();
  });

  // 10% of the 7d with 60% gone spares the token lane's 4th to 6th cells.
  test("draws the lanes' spare cells in the colors option's pace.spare", { options: { limit_style: "lanes", colors: "pace.spare=#112233" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 10, 0.6)]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "seven_day")).colors.slice(3, 6)).toEqual(Array(3).fill("#112233"));
    await ui.unmount();
  });

  // 80% of the 7d with 45% gone impacts more cells than the token lane holds, so the time lane's 3 lit cells draw deep red.
  test("draws the lanes' deep-red time lane in the colors option's pace.severe", { options: { limit_style: "lanes", colors: "pace.severe=#112233" } }, async ($, on) => {
    stubHint(on, START);
    await startWithLimits($, on, [reading("seven_day", 80, 0.45)]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "seven_day")).backgrounds.slice(0, 3)).toEqual(Array(3).fill("#112233"));
    await ui.unmount();
  });

  test("names the run-out warning's sign among what the warnings colour sets", async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: [] }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    expect(await ui.find({ type: "Text", text: "the compaction line's diamond and link, the run-out warning's sign" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /forecast/ })).toBeUndefined();
    await ui.unmount();
  });

  test("writes to an installed copy's rows, named for its marketplace", async ($, on) => {
    clockOn(on, START);
    const written: string[] = [];
    const installed = (field: string, value: ConfigValue): ConfigRow => ({ ...configRow(field, value), key: `cockpit@cc-mods.${field}`, provider: { plugin: "cockpit@cc-mods", tier: "user" } });
    const other: ConfigRow = { ...configRow("gradients", true), key: "otherplugin.gradients", provider: { plugin: "otherplugin", tier: "user" } };
    on("config.list", () => ({ value: [other, installed("colors", ""), installed("gradients", true)] }));
    on("config.set", (_$, e) => {
      written.push(e.key);
      return { value: e.value };
    });
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    await ui.press({ key: "gradients" });
    await ui.input({ key: "turns.from", text: "#123456" });
    await ui.unmount();
    expect(written).toEqual(["cockpit@cc-mods.gradients", "cockpit@cc-mods.colors"]);
  });

  test("an empty field drops the colour from the colors option", { options: { colors: "pr.open=#000000,turns.to=#abcdef" } }, async ($, on) => {
    const { written } = await colorsPane($, on, { colors: "pr.open=#000000,turns.to=#abcdef" }, async (ui) => {
      await ui.input({ key: "turns.to", text: "" });
    });
    expect(written).toEqual([["colors", "pr.open=#000000"]]);
  });

  test("the default typed out drops the colour from the colors option", { options: { colors: "pr.open=#000000" } }, async ($, on) => {
    const { written } = await colorsPane($, on, { colors: "pr.open=#000000" }, async (ui) => {
      await ui.input({ key: "pr.open", text: "#facc15" });
    });
    expect(written).toEqual([["colors", ""]]);
  });

  test("a colour that does not read writes nothing and says why", async ($, on) => {
    const { written, toasts } = await colorsPane($, on, {}, async (ui) => {
      await ui.input({ key: "turns.from", text: "blue" });
    });
    expect(written).toEqual([]);
    expect(toasts).toEqual(["Cockpit colours: blue is not a colour. Type six hex digits, as #22d3d8."]);
  });

  test("with gradients off the colours pane asks for a gradient's first colour only, and its button turns them on", { options: { gradients: false } }, async ($, on) => {
    const { written } = await colorsPane($, on, { gradients: false }, async (ui) => {
      expect(await ui.find({ type: "Input", key: "turns.from" })).toBeDefined();
      expect(await ui.find({ type: "Input", key: "turns.to" })).toBeUndefined();
      expect(await ui.find({ type: "Input", key: "context.mid" })).toBeDefined();
      // The mod's own button face, as Compact and Start fresh have, not the engine's [ label ].
      expect((await ui.find({ type: "Button", key: "gradients" }))?.props.plain).toBe(true);
      expect((await ui.find({ type: "Text", text: /^▌ ◑ Turn gradients on ▐$/ }))?.props).toMatchObject({ color: "#c7d2fe", backgroundColor: "#4f46e5" });
      await ui.press({ key: "gradients" });
    });
    expect(written).toEqual([["gradients", true]]);
  });

  // The usage lookup. A test's engine answers the session's credential as a handle, as the engine does (the secret
  // never reaches the mod), and the requests to Anthropic's host are recorded with the handle each carried. The usage
  // and profile answers are what a test sets; a function answer returns the status and body text, or throws as a
  // refused request does.
  const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
  const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
  type Answer = { status: number; text: string } | { deny: string };
  type Auth = { handle: string; kind: "bearer" | "api-key" } | null;
  const extraUsage = (extra: Record<string, unknown> = {}) => JSON.stringify({ extra_usage: { is_enabled: true, used_credits: 1011, monthly_limit: 1500, decimal_places: 2, currency: "EUR", spend_limit_reached: false, disabled_reason: null, ...extra } });
  // A profile answer whose subscription began 2024-07-17T23:34:49Z, billing day 17 in UTC.
  const profileOk = (): Answer => ({ status: 200, text: JSON.stringify({ organization: { subscription_created_at: "2024-07-17T23:34:49Z" } }) });
  // The billing days the mod writes to its state, in order.
  const billingKept = (on: On) => {
    const days: unknown[] = [];
    on("state.set", { plugin: "cockpit", key: "billing" }, ($, e, next) => {
      days.push(e.value);
      return next(e);
    });
    return days;
  };
  const lookupWorld = (on: On, { auth = { handle: "handle-1", kind: "bearer" }, usage = () => ({ status: 200, text: extraUsage() }), profile = profileOk }: { auth?: Auth; usage?: () => Answer; profile?: () => Answer } = {}) => {
    const asked: { url: string; auth?: string; beta?: string }[] = [];
    // The mod times its lookups by the engine's clock, which a test moves.
    const clock = clockOn(on);
    on("session.authorize", () => ({ value: auth }));
    on("http.fetch", (_$, e) => {
      if (!e.url.startsWith("https://api.anthropic.com/")) return { value: { status: 200, ok: true, headers: {}, text: md } };
      asked.push({ url: e.url, auth: e.init?.auth, beta: e.init?.headers?.["anthropic-beta"] });
      const answer = e.url === USAGE_URL ? usage() : profile();
      if ("deny" in answer) return { deny: answer.deny };
      return { value: { status: answer.status, ok: answer.status >= 200 && answer.status < 300, headers: {}, text: answer.text } };
    });
    return { asked, clock };
  };
  // A turn of the main conversation ends, and the lookup it starts unawaited runs out on the settled clock.
  const endTurn = async ($: Engine, on: On) => {
    await $.turn.complete({ answer: "", isAborted: false, turnId: "t1", reason: "answer", durationMs: 1_000 });
    await clockOn(on).settle();
  };
  const sevenUsedUp = (): SessionRateLimit[] => [sevenResettingAt(100, localAt(1, 16))];

  test("sends the engine's credential with the beta header to both endpoints, and reads a 200 from both as the normal path", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const { asked } = lookupWorld(on);
    await startWithLimits($, on, sevenUsedUp());
    await endTurn($, on);
    expect(asked).toEqual([
      { url: USAGE_URL, auth: "handle-1", beta: "oauth-2025-04-20" },
      { url: PROFILE_URL, auth: "handle-1", beta: "oauth-2025-04-20" },
    ]);
  });

  // The 7d is at 100% in each: without the option, a first-party login of the bearer kind, no request goes out.
  for (const [what, options, auth] of [
    ["usage_lookup is unset", {}, { handle: "handle-1", kind: "bearer" }],
    ["usage_lookup is false", { usage_lookup: false }, { handle: "handle-1", kind: "bearer" }],
    ["the session holds no first-party login", { usage_lookup: true }, null],
    ["the credential is an api key", { usage_lookup: true }, { handle: "handle-1", kind: "api-key" }],
  ] as const)
    test(`makes no request to api.anthropic.com and draws no credits tag when ${what}`, { options }, async ($, on) => {
      stubHint(on, START);
      on("turn.complete", (_$, e) => ({ text: e.answer }));
      const { asked } = lookupWorld(on, { auth });
      // Credits an earlier session with the option on left in the state are not drawn with it off.
      if (options.usage_lookup !== true) on("state.get", { plugin: "cockpit", key: "credits" }, () => ({ value: { value: { at: 0, enabled: true, spent: 1011, cap: 1500, decimals: 2, currency: "EUR", capReached: false, reason: null }, version: 1 } }));
      await startWithLimits($, on, sevenUsedUp());
      await endTurn($, on);
      expect(asked).toEqual([]);
      const ui = await mountHint($);
      expect(await ui.find({ type: "Box", key: "credits" })).toBeUndefined();
      await ui.unmount();
    });

  // The credits the mod last kept as the session's state, parsed from the usage response's extra_usage.
  const creditsKept = (on: On) => {
    const kept: unknown[] = [];
    on("state.set", { plugin: "cockpit", key: "credits" }, ($, e, next) => {
      kept.push(e.value);
      return next(e);
    });
    return kept;
  };
  const fiveUsedUp = (): SessionRateLimit[] => [{ kind: "five_hour", percentUsed: 100, resetsAt: localAt(0, 23, 59).toISOString() }, sevenResettingAt(60, localAt(3, 16))];

  for (const [what, limits] of [["7d", sevenUsedUp], ["5h", fiveUsedUp]] as const)
    test(`calls the usage endpoint once at the end of a turn with the ${what} at 100%, and keeps extra_usage's fields`, { options: { usage_lookup: true } }, async ($, on) => {
      stubHint(on, START);
      on("turn.complete", (_$, e) => ({ text: e.answer }));
      const kept = creditsKept(on);
      const { asked, clock } = lookupWorld(on, { usage: () => ({ status: 200, text: extraUsage({ spend_limit_reached: true, disabled_reason: "out_of_credits" }) }) });
      await startWithLimits($, on, limits());
      await endTurn($, on);
      expect(asked.filter((r) => r.url === USAGE_URL)).toHaveLength(1);
      expect(kept).toEqual([{ at: clock.now(), enabled: true, spent: 1011, cap: 1500, decimals: 2, currency: "EUR", capReached: true, reason: "out_of_credits" }]);
    });

  // The first lookup says €10.11 spent, the next €28.51 a minute later: the session keeps the first amount.
  test("keeps the amount spent that the session's first successful lookup reported, and no later one", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const base: unknown[] = [];
    on("state.set", { plugin: "cockpit", key: "creditsBase" }, ($, e, next) => {
      base.push(e.value);
      return next(e);
    });
    let spent = 1011;
    const { asked, clock } = lookupWorld(on, { usage: () => ({ status: 200, text: extraUsage({ used_credits: spent }) }) });
    await startWithLimits($, on, sevenUsedUp());
    await endTurn($, on);
    spent = 2851;
    await clock.advance(60_000);
    await endTurn($, on);
    expect(asked.filter((r) => r.url === USAGE_URL)).toHaveLength(2);
    expect(base).toEqual([{ spent: 1011 }]);
  });

  test("calls no endpoint at the end of a turn with neither the 5h nor the 7d at 100%", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const { asked } = lookupWorld(on);
    await startWithLimits($, on, [sevenResettingAt(80, localAt(2, 16)), { kind: "five_hour", percentUsed: 40, resetsAt: localAt(0, 23, 59).toISOString() }]);
    await endTurn($, on);
    expect(asked).toEqual([]);
  });

  // A 7d refused until an hour past the engine's clock has not reset by it. START lies in the past, so by the machine's
  // clock that refusal has long reset.
  test("counts a refused window as used up until the engine's clock reaches its reset", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    on("state.get", { plugin: "cockpit", key: "rejected" }, () => ({ value: { value: { seven_day: clockOn(on).now() + 3_600_000 }, version: 1 } }));
    const { asked } = lookupWorld(on);
    await startWithLimits($, on, [sevenResettingAt(60, localAt(3, 16))]);
    await endTurn($, on);
    expect(asked[0]?.url).toBe(USAGE_URL);
  });

  // A lookup that fails, each way it can: an error and a refusal (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC refuses a
  // request that carries the credential), an error status, a body that is no JSON. The 7d is used up in each, the row
  // draws without an error or a toast, and the credits tag stays hidden.
  const FAILURES: [string, () => Answer][] = [
    ["errors", () => ({ deny: "socket hang up" })],
    ["is refused while CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set", () => ({ deny: "refused: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set" })],
    ["answers 401", () => ({ status: 401, text: "{}" })],
    ["returns a body the mod cannot read", () => ({ status: 200, text: "<html>" })],
  ];
  for (const [what, usage] of FAILURES)
    test(`leaves the credits tag hidden and the row without an error when the usage lookup ${what}`, { options: { usage_lookup: true } }, async ($, on) => {
      stubHint(on, START);
      on("turn.complete", (_$, e) => ({ text: e.answer }));
      const toasts: string[] = [];
      on("ui.toast", (_$, e) => {
        toasts.push(e.text);
        return { value: undefined };
      });
      const kept = creditsKept(on);
      const { asked } = lookupWorld(on, { usage });
      await startWithLimits($, on, sevenUsedUp());
      await endTurn($, on);
      expect(asked.map((r) => r.url)).toEqual([USAGE_URL]);
      expect(kept).toEqual([]);
      expect(toasts).toEqual([]);
      const ui = await mountHint($);
      expect(await ui.find({ type: "Text", text: "O" })).toBeDefined();
      expect(await creditsTag(ui)).toBeUndefined();
      await ui.unmount();
    });

  // No text of the mod outside /config suggests switching the option on: with it off, the 7d at 100% and a refusal seen,
  // every tag and explanation reads as it did before the option.
  test("never mentions the usage_lookup option outside /config", async ($, on) => {
    stubHint(on, START);
    on("state.get", { plugin: "cockpit", key: "rejected" }, () => ({ value: { value: { seven_day: clockOn(on).now() + 3_600_000 }, version: 1 } }));
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    const texts = [...(await ui.findAll({ type: "Text" })).map(flat), ...(await explanationsIn(ui)).map(flat)].join(" ");
    expect(texts).toContain("7d at 100%");
    expect(texts).not.toMatch(/lookup|credits/i);
    await ui.unmount();
  });

  // The tags the order pane lists for a row, in the layout the options give: the mod's own default, or a saved one.
  const orderedTags = async ($: Engine, on: On, row: string) => {
    clockOn(on, START);
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-order", props: { title: "Cockpit order", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    const props = (await ui.find({ type: "Client", key: "tags" }))?.props.props;
    await ui.unmount();
    const items: unknown[] = typeof props === "object" && props !== null && "items" in props && Array.isArray(props.items) ? props.items : [];
    const at = items.indexOf(row);
    return items.slice(at + 1, items.indexOf(`row-${Number(row.slice(4)) + 1}`));
  };

  test("places the credits tag after limit_5h in the default layout, a gap on each side", async ($, on) => {
    expect((await orderedTags($, on, "row-2")).slice(4, 9)).toEqual(["limit_5h", "gap-1", "credits", "gap-1", "context"]);
  });

  test("places the credits tag after limit_5h in a saved layout that does not name it", { options: { layout: "folders;prompt;model,limit_7d,limit_5h,context;fresh;compact;explain" } }, async ($, on) => {
    expect((await orderedTags($, on, "row-2")).slice(0, 5)).toEqual(["model", "limit_7d", "limit_5h", "credits", "context"]);
  });

  test("places the cache_hits tag after cache and the agent_cache_hits tag after it in the default layout, a gap before each", async ($, on) => {
    const tags = await orderedTags($, on, "row-2");
    expect(tags.slice(tags.indexOf("cache"), tags.indexOf("cache") + 6)).toEqual(["cache", "gap-1", "cache_hits", "gap-1", "agent_cache_hits", "hidden"]);
  });

  test("places the cache_hits tag after cache and the agent_cache_hits tag after it in a saved layout that names neither", { options: { layout: "folders;prompt;model,cache,context;fresh;compact;explain" } }, async ($, on) => {
    const tags = await orderedTags($, on, "row-2");
    expect(tags.slice(tags.indexOf("cache"), tags.indexOf("cache") + 4)).toEqual(["cache", "cache_hits", "agent_cache_hits", "context"]);
  });

  // The sample spends 67% of its cap, 3 of the default 5 cells, or 4 of 6 at credits_length 6.
  for (const [title, options, bar] of [
    ["draws a sample credits tag while the order pane shows and no credits state exists", {}, "TTT__"],
    ["draws the sample credits tag at credits_length 6 while the order pane shows", { credits_length: 6 }, "TTTT__"],
  ] as const)
    test(title, { options }, async ($, on) => {
      stubHint(on, START);
      clockOn(on);
      on("session.start", ($, e) => ({ cwd: e.cwd }));
      on("session.usage", () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }));
      on("session.model", () => ({ value: "claude-opus-5-5" }));
      on("ui.panes", () => ({ value: [{ id: "cockpit-order", title: "Cockpit order", isShown: true, isFocused: false, isPlaced: true, plugin: "cockpit" }] }));
      await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
      const ui = await mountHint($);
      await caughtUp(on, ui);
      // The sample's billing month is unknown, so the bottom lane is empty.
      expect(await creditsTag(ui)).toEqual({ badge: " € ", bar });
      expect(await explanationOf(ui, "credits")).toBe("€ at 67%: €10.11 of €15.00 spent.");
      await ui.unmount();
    });

  // The badge and the spent cells as drawn, colour by colour.
  const creditsColors = async (ui: { find: Mounted["find"] }) => {
    const [badge, ...bar] = elements(must(await ui.find({ type: "Box", key: "credits" }), "the credits tag").children);
    return { badge: badge?.props, spent: bar.slice(0, 4).map(({ props }) => props.color) };
  };

  test("draws the credits tag in the colors option's credits.from and credits.to, the badge on credits.to, the label white on a dark one", { options: { usage_lookup: true, colors: "credits.from=#112233,credits.to=#445566" } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf());
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    const { badge, spent } = await creditsColors(ui);
    expect(badge).toMatchObject({ backgroundColor: "#445566", color: "#ffffff" });
    expect(spent[0]).toBe("#112233");
    await ui.unmount();
  });

  // credits.spent, the one colour the tag had before its gradient, is read as the gradient's light end: with gradients on
  // the first spent cell, the badge staying on credits.to; with them off the badge and all 4 spent cells.
  for (const [gradients, badge, cells] of [
    [true, "#86198f", 1],
    [false, "#112233", 4],
  ] as const)
    test(`draws the colors option's credits.spent as credits.from, with gradients ${gradients ? "on" : "off"}`, { options: { usage_lookup: true, credits_length: 7, gradients, colors: "credits.spent=#112233" } }, async ($, on) => {
      stubHint(on, START);
      holding(on, creditsOf());
      await startWithLimits($, on, sevenUsedUp());
      const ui = await mountHint($);
      const drawn = await creditsColors(ui);
      expect(drawn.badge).toMatchObject({ backgroundColor: badge });
      expect(drawn.spent.slice(0, cells)).toEqual(Array(cells).fill("#112233"));
      await ui.unmount();
    });

  for (const colors of ["credits.from=#445566,credits.spent=#112233", "credits.spent=#112233,credits.from=#445566"])
    test(`draws credits.from over credits.spent where the colors option names both: ${colors}`, { options: { usage_lookup: true, colors } }, async ($, on) => {
      stubHint(on, START);
      holding(on, creditsOf());
      await startWithLimits($, on, sevenUsedUp());
      const ui = await mountHint($);
      expect((await creditsColors(ui)).spent[0]).toBe("#445566");
      await ui.unmount();
    });

  test("lists credits.from and credits.to in a group of their own in the colours pane, with their defaults, the dark end as the badge", async ($, on) => {
    clockOn(on, START);
    on("config.list", () => ({ value: [] }));
    const ui = await $.ui.mount({ plugin: "cockpit", surface: "terminal", component: "Pane", requestId: "cockpit-colors", props: { title: "Cockpit colours", isFocused: true, bodyColumns: 80, placement: "dock", ...SITE } });
    const lines = await colourLines(ui);
    const at = lines.indexOf("Usage credits bar and badge");
    expect(lines.slice(at, at + 4)).toEqual(["Usage credits bar and badge", "credits.from=#d946ef light end", "credits.to=#86198f dark end, the badge", expect.stringMatching(/^Context bar and badge$/)]);
    expect(lines.filter((line) => line.startsWith("credits.spent="))).toEqual([]);
    await ui.unmount();
  });

  for (const gradients of [true, false])
    test(`lists only hits.spark and hits.bust in a Cache hits group of their own in the colours pane, with their defaults, with gradients ${gradients ? "on" : "off"}`, { options: { gradients } }, async ($, on) => {
      await colorsPane($, on, { gradients }, async (ui) => {
        const lines = await colourLines(ui);
        const at = lines.indexOf("Cache hits");
        expect(lines.slice(at, at + 4)).toEqual(["Cache hits", "hits.spark=#4ade80 the sparks and the badge", "hits.bust=#ef4444 a bust and the bust count", expect.stringMatching(/^Subagents' cache hits$/)]);
      });
    });

  for (const gradients of [true, false])
    test(`lists only the agent_cache_hits colours agent_hits.spark and agent_hits.bust in a Subagents' cache hits group of their own in the colours pane, with their defaults, with gradients ${gradients ? "on" : "off"}`, { options: { gradients } }, async ($, on) => {
      await colorsPane($, on, { gradients }, async (ui) => {
        const lines = await colourLines(ui);
        const at = lines.indexOf("Subagents' cache hits");
        expect(lines.slice(at, at + 4)).toEqual(["Subagents' cache hits", "agent_hits.spark=#60a5fa the sparks and the badge", "agent_hits.bust=#ef4444 a bust and the bust count", expect.stringMatching(/^Cache chip, warm$/)]);
      });
    });

  test("lists no hits.low or agent_hits.low in the colours pane while the colors option holds them, only the spark and bust colours under each cache hits group", { options: { colors: "hits.low=#0000ff,agent_hits.low=#0000ff" } }, async ($, on) => {
    await colorsPane($, on, { colors: "hits.low=#0000ff,agent_hits.low=#0000ff" }, async (ui) => {
      const lines = await colourLines(ui);
      const at = lines.indexOf("Cache hits");
      expect(lines.slice(at, at + 7)).toEqual(["Cache hits", "hits.spark=#4ade80 the sparks and the badge", "hits.bust=#ef4444 a bust and the bust count", "Subagents' cache hits", "agent_hits.spark=#60a5fa the sparks and the badge", "agent_hits.bust=#ef4444 a bust and the bust count", "Cache chip, warm"]);
      expect(lines.filter((line) => /^(agent_)?hits\.low=/.test(line))).toEqual([]);
    });
  });

  // The subagents' costs chip's amber stops, #fbbf24 and #b45309, after the prompts chip's.
  test("lists the agent_turns chip's agent_turns.from and agent_turns.to in a group of their own after the prompts chip in the colours pane, with the subagents' costs chip's defaults", async ($, on) => {
    await colorsPane($, on, {}, async (ui) => {
      const lines = await colourLines(ui);
      const at = lines.indexOf("Prompts chip");
      expect(lines.slice(at + 3, at + 7)).toEqual(["Subagents' turns chip", "agent_turns.from=#fbbf24 light end", "agent_turns.to=#b45309 dark end, the mark", "Costs chip"]);
    });
  });

  // The mark on the darker stop, the value's first glyph on the lighter.
  test("draws the agent_turns chip in agent_turns.from and agent_turns.to, and leaves the subagents' costs chip in its own", { options: { colors: "agent_turns.from=#112233,agent_turns.to=#445566" } }, async ($, on) => {
    const ui = await turnsDrawn($, on, 3, { a: 2 });
    const stopsOf = async (key: string) => {
      const [mark, value] = elements(must(await ui.find({ type: "Box", key }), `the ${key} chip`).children);
      return [mark?.props.backgroundColor, elements(value?.children ?? [])[0]?.props.color];
    };
    expect(await stopsOf("agent_turns")).toEqual(["#445566", "#112233"]);
    expect(await stopsOf("agents")).toEqual(["#b45309", "#fbbf24"]);
    await ui.unmount();
  });

  test("with gradients off the colours pane lists credits.from alone for the usage credits", { options: { gradients: false } }, async ($, on) => {
    await colorsPane($, on, { gradients: false }, async (ui) => {
      expect(await ui.find({ type: "Input", key: "credits.from" })).toBeDefined();
      expect(await ui.find({ type: "Input", key: "credits.to" })).toBeUndefined();
    });
  });

  // The invoices fall on the 17th for a start of 2024-07-17T23:34:49Z, which is the 18th in Warsaw: the day is the UTC one.
  test("keeps the UTC day of the subscription's start as the billing day", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const days = billingKept(on);
    lookupWorld(on);
    await startWithLimits($, on, sevenUsedUp());
    await endTurn($, on);
    expect(days).toEqual([17]);
  });

  // Pacing, by the engine's clock: one lookup a minute at most; after a failure a wait of a minute, doubling with each
  // failure in a row to an hour; a success ends the wait.
  const MINUTE = 60_000;
  // Turns end `gaps` apart (ms), the first at once; each answers the way `answers` has it, the last one repeating.
  const turnsAt = async ($: Engine, on: On, gaps: number[], answers: ("ok" | "fail")[], { profileFails = false } = {}) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    let turn = 0;
    const { asked, clock } = lookupWorld(on, { usage: () => (answers[Math.min(turn, answers.length - 1)] === "ok" ? { status: 200, text: extraUsage() } : { status: 500, text: "" }), ...(profileFails ? { profile: () => ({ status: 500, text: "" }) } : {}) });
    await startWithLimits($, on, sevenUsedUp());
    const calls: number[] = [];
    for (const gap of gaps) {
      await clock.advance(gap);
      const before = asked.filter((r) => r.url === USAGE_URL).length;
      await endTurn($, on);
      if (asked.filter((r) => r.url === USAGE_URL).length > before) calls.push(turn);
      turn++;
    }
    return { asked, calls };
  };

  test("makes at most one usage lookup a minute, and calls the profile endpoint once", { options: { usage_lookup: true } }, async ($, on) => {
    // Turns at 0, 30 and 60 s: the second is within the minute, the third is not.
    const { asked, calls } = await turnsAt($, on, [0, 30_000, 30_000], ["ok"]);
    expect(calls).toEqual([0, 2]);
    expect(asked.map((r) => r.url)).toEqual([USAGE_URL, PROFILE_URL, USAGE_URL]);
  });

  test("calls the profile endpoint on each lookup, a minute after a failed call, until one answers, and then no more", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    let profileCalls = 0;
    const days = billingKept(on);
    const { asked, clock } = lookupWorld(on, { profile: () => (++profileCalls === 1 ? { status: 500, text: "" } : profileOk()) });
    await startWithLimits($, on, sevenUsedUp());
    // Turns at 0 s, 30 s, 60 s and 120 s: the first profile call fails, the second turn is within the minute it waits.
    for (const gap of [0, 30_000, 30_000, 60_000]) {
      await clock.advance(gap);
      await endTurn($, on);
    }
    expect(asked.map((r) => r.url)).toEqual([USAGE_URL, PROFILE_URL, USAGE_URL, PROFILE_URL, USAGE_URL]);
    expect(days).toEqual([17]);
  });

  test("waits a minute after a failed usage lookup, and makes none within it", { options: { usage_lookup: true } }, async ($, on) => {
    // Turns at 0 s (fails), 59.9 s and 60 s.
    const { calls } = await turnsAt($, on, [0, MINUTE - 100, 100], ["fail"]);
    expect(calls).toEqual([0, 2]);
  });

  test("doubles the wait after each failure in a row: 1, 2 and 4 minutes", { options: { usage_lookup: true } }, async ($, on) => {
    // Failures at 0, 1 and 3 minutes; the turns just short of each wait end make no call, those at it do.
    const gaps = [0, MINUTE - 100, 100, 2 * MINUTE - 100, 100, 4 * MINUTE - 100, 100];
    expect((await turnsAt($, on, gaps, ["fail"])).calls).toEqual([0, 2, 4, 6]);
  });

  test("ends the wait at a success: the next failure waits a minute again", { options: { usage_lookup: true } }, async ($, on) => {
    // Fail at 0, fail at 1 min (a 2 min wait), succeed at 3 min, fail at 4 min (a 1 min wait again, not 4), then call at 5 min.
    const gaps = [0, MINUTE, 2 * MINUTE, MINUTE, MINUTE - 100, 100];
    expect((await turnsAt($, on, gaps, ["fail", "fail", "ok", "fail", "fail", "fail"])).calls).toEqual([0, 1, 2, 3, 5]);
  });

  test("ends the wait at a usage success even when the profile call then fails: the next wait is a minute", { options: { usage_lookup: true } }, async ($, on) => {
    // Fail at 0, then a usage success at 1 min whose profile call fails: a 1 min wait, not the 2 min of a second failure in a row.
    const { calls } = await turnsAt($, on, [0, MINUTE, MINUTE], ["fail", "ok", "ok"], { profileFails: true });
    expect(calls).toEqual([0, 1, 2]);
  });

  // The pacing is the session's state, so a reload of the module keeps it.
  const PACE = { plugin: "cockpit", key: "lookupPace" } as const;
  test("keeps the lookup pacing in the session's state", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const paced: unknown[] = [];
    on("state.set", PACE, ($, e, next) => {
      paced.push(e.value);
      return next(e);
    });
    const { asked, clock } = lookupWorld(on, { usage: () => ({ status: 500, text: "" }) });
    await startWithLimits($, on, sevenUsedUp());
    await endTurn($, on);
    expect(paced.at(-1)).toEqual({ notBefore: clock.now() + MINUTE, failures: 1 });
  });

  test("makes no lookup within the wait a reloaded module finds in the session's state", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    on("turn.complete", (_$, e) => ({ text: e.answer }));
    const notBefore = clockOn(on).now() + 30_000;
    on("state.get", PACE, () => ({ value: { value: { notBefore, failures: 0 }, version: 1 } }));
    const { asked, clock } = lookupWorld(on);
    await startWithLimits($, on, sevenUsedUp());
    await endTurn($, on);
    expect(asked).toEqual([]);
    await clock.advance(30_000);
    await endTurn($, on);
    expect(asked[0]?.url).toBe(USAGE_URL);
  });

  // A session whose state already holds a lookup's credits, and the billing day; its limits are what the test starts with.
  const creditsOf = (extra: Partial<StatusCredits> = {}): StatusCredits => ({ at: START, enabled: true, spent: 1011, cap: 1500, decimals: 2, currency: "EUR", capReached: false, reason: null, ...extra });
  const holding = (on: On, credits: StatusCredits, billing?: number, rejected?: Record<string, number>) => {
    clockOn(on);
    lookupSays(on, credits);
    if (billing !== undefined) on("state.get", { plugin: "cockpit", key: "billing" }, () => ({ value: { value: billing, version: 1 } }));
    if (rejected) on("state.get", { plugin: "cockpit", key: "rejected" }, () => ({ value: { value: rejected, version: 1 } }));
  };
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  // The date a reset reads as: `Nov 17 4 PM` for 4 PM local on that day.
  const dateAt = (at: Date) => `${MONTHS[at.getMonth()]} ${at.getDate()} 4 PM`;
  // The credits tests that work out cells for a 7-cell bar set credits_length 7, as the bar's default is 5.
  const creditsTag = async (ui: { find: Mounted["find"] }) => {
    const tag = await ui.find({ type: "Box", key: "credits" });
    if (!tag) return undefined;
    const [badge, ...bar] = elements(tag.children);
    return { badge: flat(badge), bar: litCells(bar) };
  };

  // The tag's text and bar. The billing day is 5 days out, so the reset is the date 5 days from today at the 7d's 4 PM.
  test("draws the credits tag: € on its badge, the share spent as cells, and its explanation with the reset", { options: { usage_lookup: true, credits_length: 7, limit_style: "classic" } }, async ($, on) => {
    stubHint(on, START);
    const billing = localAt(5, 16);
    holding(on, creditsOf(), billing.getDate());
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    // 1011 of 1500 is 67%: 4 of 7 cells at credits_length 7 on the top lane. The month that began on the 1st is about 84% gone, 5 cells below.
    expect(await creditsTag(ui)).toEqual({ badge: " € ", bar: "BBBBU__" });
    expect(await explanationOf(ui, "credits")).toBe(`€ at 67%: €10.11 of €15.00 spent, it resets on ${dateAt(billing)}.`);
    await ui.unmount();
  });

  test("draws the credits bar at credits_length 10", { options: { usage_lookup: true, credits_length: 10 } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf());
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    // 67% of 10 cells, floored, with no billing day for a month below.
    expect((await creditsTag(ui))?.bar).toBe("TTTTTT____");
    await ui.unmount();
  });

  // The cells a tag's bar draws: the gauge's on each side of its pipe, any other style's in all.
  const cellsOf = async (ui: { find: Mounted["find"] }, key: string) => {
    const { bar } = await limitTagOf(ui, key);
    return bar.includes("│") ? bar.split("│").map((side) => side.length) : bar.length;
  };
  const creditsAndSeven = async ($: Engine, on: On) => {
    stubHint(on, START);
    holding(on, creditsOf());
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    const drawn = { credits: await cellsOf(ui, "credits"), "7d": await cellsOf(ui, "seven_day") };
    await ui.unmount();
    return drawn;
  };
  for (const [style, credits, seven] of [["classic", 5, 14], ["lanes", 5, 14], ["notch", 5, 14], ["gauge", [2, 2], [7, 7]]] as const)
    test(`draws the credits bar in ${style} at its default of 5 cells while credits_length is unset, the 7d bar at its limit_7d_length 14`, { options: { usage_lookup: true, limit_style: style, limit_7d_length: 14 } }, async ($, on) => {
      expect(await creditsAndSeven($, on)).toEqual({ credits, "7d": seven });
    });
  for (const [style, credits, seven] of [["classic", 6, 14], ["lanes", 6, 14], ["notch", 6, 14], ["gauge", [3, 3], [7, 7]]] as const)
    test(`draws the credits bar in ${style} at credits_length 6, the 7d bar still at its limit_7d_length 14`, { options: { usage_lookup: true, limit_style: style, limit_7d_length: 14, credits_length: 6 } }, async ($, on) => {
      expect(await creditsAndSeven($, on)).toEqual({ credits, "7d": seven });
    });
  for (const [title, length, credits] of [
    ["draws a 1-cell credits bar at credits_length 0, the shortest a bar gets", 0, 1],
    ["draws a 6-cell credits bar at credits_length 6.7, a fraction rounded down", 6.7, 6],
  ] as const)
    test(title, { options: { usage_lookup: true, limit_style: "classic", credits_length: length } }, async ($, on) => {
      expect((await creditsAndSeven($, on)).credits).toBe(credits);
    });

  test("lights the credits lanes' top lane to the share spent at credits_length 6, the 7d lanes still 14 cells", { options: { usage_lookup: true, limit_style: "lanes", limit_7d_length: 14, credits_length: 6 } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf({ spent: 750 }));
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    // €7.50 of €15.00 is 50%, 3 of 6 cells on top; with no billing day the month below is empty.
    expect((await creditsTag(ui))?.bar).toBe("TTT___");
    expect(await cellsOf(ui, "seven_day")).toBe(14);
    await ui.unmount();
  });

  test("explains the credits without a reset and draws no month below when the 7d has no reset time", { options: { usage_lookup: true, credits_length: 7 } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf(), 17);
    await startWithLimits($, on, [{ kind: "seven_day", percentUsed: 100 }]);
    const ui = await mountHint($);
    expect((await creditsTag(ui))?.bar).toBe("TTTT___");
    expect(await explanationOf(ui, "credits")).toBe("€ at 67%: €10.11 of €15.00 spent.");
    await ui.unmount();
  });

  // A day and hour of the month after START's, in the local time zone: November, as START falls on Oct 27 UTC. Nov 1 to Dec 1
  // is a month of 30 days. A test's clock starts at an offset from START, so it never starts at a fixed date.
  const inNovember = (day: number, hour = 16, minute = 0): Date => {
    const start = new Date(START);
    return new Date(start.getFullYear(), start.getMonth() + 1, day, hour, minute);
  };
  // The 7d at 100%, resetting at `hour` local on the day after `now`'s: its time of day is the billing month's.
  const sevenAfter = (now: number, hour = 16, minute = 0): SessionRateLimit[] => {
    const day = new Date(now);
    return [sevenResettingAt(100, new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, hour, minute))];
  };
  // A session whose clock starts at `now`, whose state holds `credits` and the billing day, started with `limits`.
  const creditsStarted = async ($: Engine, on: On, now: number, credits: Partial<StatusCredits>, billing: number | undefined, limits: SessionRateLimit[]) => {
    stubHint(on, now);
    holding(on, creditsOf({ at: now, ...credits }), billing);
    await startWithLimits($, on, limits);
  };
  // What `read` takes from the credits tag of a session creditsStarted starts.
  const creditsRead = async <T>($: Engine, on: On, now: number, credits: Partial<StatusCredits>, billing: number | undefined, limits: SessionRateLimit[], read: (ui: Mounted<"terminal", "PromptHint">) => Promise<T>): Promise<T> => {
    await creditsStarted($, on, now, credits, billing, limits);
    const ui = await mountHint($);
    const found = await read(ui);
    await ui.unmount();
    return found;
  };
  // The credits explanation.
  const creditsExplained = ($: Engine, on: On, now: number, credits: Partial<StatusCredits>, billing: number | undefined, limits = sevenAfter(now)) => creditsRead($, on, now, credits, billing, limits, (ui) => explanationOf(ui, "credits"));
  // The credits explanation's tiers, as tiersShown walks them from a wide window down.
  const creditsTiers = async ($: Engine, on: On, now: number, credits: Partial<StatusCredits>, billing: number | undefined, limits = sevenAfter(now)) => {
    await creditsStarted($, on, now, credits, billing, limits);
    return tiersShown($, on, "credits");
  };
  // The credits tag as limitTagOf draws a limit's.
  const creditsDrawn = ($: Engine, on: On, now: number, credits: Partial<StatusCredits>, billing: number | undefined, limits = sevenAfter(now)) => creditsRead($, on, now, credits, billing, limits, (ui) => limitTagOf(ui, "credits"));
  // The colors option that gives the 7d the credits gradient's defaults, so the 7d's lit cells are what the credits
  // spent cells draw at the same length, credits_length 7 against the 7d's default 7.
  const AS_CREDITS = "limit.7d.from=#d946ef,limit.7d.to=#86198f";
  // The 5h used up, which draws the credits tag, and a 7d at 1% a seventh into its window, resetting 6 days after `now` at
  // `now`'s clock time, which keeps the billing month's. Paced and short of par, the 7d draws its gradient on its first 6
  // of 7 cells in every style: the glyphs in lanes, the backgrounds in classic and notch. Without a pace they would be grey.
  const sevenLit = (now: number): SessionRateLimit[] => {
    const day = new Date(now);
    return [{ kind: "five_hour", percentUsed: 100 }, sevenResettingAt(1, new Date(day.getFullYear(), day.getMonth(), day.getDate() + 6, day.getHours(), day.getMinutes()))];
  };
  const badgeProps = async (ui: { find: Mounted["find"] }, key: string) => elements(must(await ui.find({ type: "Box", key }), `the ${key} tag`).children)[0]?.props;
  // The credits tag and the 7d tag as limitTagOf draws them, with each badge's props, in one render over sevenLit.
  const besideSeven = ($: Engine, on: On, now: number, credits: Partial<StatusCredits>, billing: number | undefined) =>
    creditsRead($, on, now, credits, billing, sevenLit(now), async (ui) => ({
      credits: { ...(await limitTagOf(ui, "credits")), badgeProps: await badgeProps(ui, "credits") },
      seven: { ...(await limitTagOf(ui, "seven_day")), badgeProps: await badgeProps(ui, "seven_day") },
    }));

  test("draws a full credits bar in classic from credits.from to credits.to as the 7d draws its gradient, the badge on credits.to", { options: { usage_lookup: true, credits_length: 7, limit_style: "classic", colors: AS_CREDITS } }, async ($, on) => {
    const { credits, seven } = await besideSeven($, on, inNovember(11).getTime(), { spent: 1500, capReached: true }, 1);
    expect(credits.colors.slice(0, 6)).toEqual(seven.backgrounds.slice(0, 6));
    expect([credits.colors[0], credits.colors[6]]).toEqual(["#d946ef", "#86198f"]);
    // The label contrasts with the badge as the 7d's does on the same colour.
    expect(credits.badgeProps).toMatchObject({ backgroundColor: "#86198f", color: seven.badgeProps?.color });
  });
  // With gradients off the credits gradient is credits.from alone, the over-pace ramp its own first colour, amber. 1500 of
  // 1500 fills the bar; 1000 of 1500 a third into the month lights 4 cells, the last 3 over pace.
  for (const [style, credits, colors] of [
    ["classic", { spent: 1500, capReached: true }, Array(7).fill("#d946ef")],
    ["lanes", { spent: 1000 }, ["#d946ef", "#fbbf24", "#fbbf24", "#fbbf24", GREY, GREY, GREY]],
  ] as const)
    test(`with gradients off draws the credits badge and every spent cell not over pace in credits.from, in ${style}`, { options: { usage_lookup: true, credits_length: 7, limit_style: style, gradients: false } }, async ($, on) => {
      const { credits: drawn } = await besideSeven($, on, inNovember(11).getTime(), credits, 1);
      expect(drawn.badgeProps).toMatchObject({ backgroundColor: "#d946ef" });
      expect(drawn.colors).toEqual([...colors]);
    });

  // A full credits bar's gradient: the 7d's 6 lit cells over sevenLit, then the dark end, which the 7d leaves unlit.
  const fullBar = (sevenCells: unknown[]) => [...sevenCells.slice(0, 6), "#86198f"];

  test("draws the credits lanes under pace: the top lane lit to the spend in the credits gradient, the bottom to the month gone, dim", { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
    // €5.00 of €15.00 is 33%, 2 of 7 cells; 18 of the 30 days of the month that began Nov 1 4 PM are 60%, 4 cells.
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(19).getTime(), { spent: 500 }, 1);
    expect(drawn.bar).toBe("▀▀▀▀▀▀▀");
    expect(drawn.colors).toEqual([...seven.colors.slice(0, 2), GREY, GREY, GREY, GREY, GREY]);
    expect(drawn.backgrounds).toEqual([DIM, DIM, DIM, DIM, GREY, GREY, GREY]);
  });

  test("draws the credits lanes over pace: the last cells of the top lane amber to red, one per cell ahead of the month, rounded up", { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
    // €10.00 of €15.00 is 67%, 4 of 7 cells; a third of the month is 2.33 cells, so the spend is 2.33 cells ahead: 3 impacted.
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { spent: 1000 }, 1);
    expect(drawn.colors).toEqual([seven.colors[0], "#fbbf24", "#f58234", RED, GREY, GREY, GREY]);
    expect(drawn.backgrounds).toEqual([DIM, DIM, GREY, GREY, GREY, GREY, GREY]);
  });

  // A third of the month is 2 cells; 1000 of 1500 would be 4 cells, 3 of them ahead, were there a pace. The lookup's state takes it away.
  for (const [title, state, lit] of [
    ["draws the credits lanes without a pace once the cap is reached: every top cell in the credits gradient, the month below dim", { capReached: true }, 7],
    ["draws the credits lanes without a pace once the credits are out: the spent cells all in the credits gradient, the month below dim", { reason: "out_of_credits" }, 4],
  ] as const)
    test(title, { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
      const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { spent: 1000, ...state }, 1);
      expect(drawn.colors).toEqual([...fullBar(seven.colors).slice(0, lit), ...Array(7 - lit).fill(GREY)]);
      expect(drawn.backgrounds).toEqual([DIM, DIM, GREY, GREY, GREY, GREY, GREY]);
    });

  test("draws the credits lanes in classic with the credits gradient on every lit cell and the month below, however far ahead the spend is", { options: { usage_lookup: true, credits_length: 7, limit_style: "classic", colors: AS_CREDITS } }, async ($, on) => {
    // 1400 of 1500 is 93%, 6 cells, 5 of them ahead of a third of the month, yet none amber or red.
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { spent: 1400 }, 1);
    expect(drawn.colors).toEqual([...seven.backgrounds.slice(0, 6), GREY]);
    expect(drawn.backgrounds).toEqual([DIM, DIM, GREY, GREY, GREY, GREY, GREY]);
  });

  // A third of the 30-day month gone. €10.11 of €15.00 is 67%, r 2.02: it runs out with half the month to go, 3 halves right
  // of the pipe, amber turning red. €3.00 is 20%, r 0.6: 40% of the pace unused, 2 halves left of it, in slate.
  for (const [title, spent, badge, bar, colors] of [
    ["fills the credits gauge right of the pipe amber to red over pace, and reads the share spent in the badge", 1011, " € 67% ", "   │█▌ ", [GREY, GREY, GREY, "#e5e7eb", "#fbbf24", "#f58234", GREY]],
    ["fills the credits gauge left of the pipe in slate under pace", 300, " € 20% ", "  █│   ", [GREY, GREY, "#94a3b8", "#e5e7eb", GREY, GREY, GREY]],
  ] as const)
    test(title, { options: { usage_lookup: true, credits_length: 7, limit_style: "gauge" } }, async ($, on) => {
      const drawn = await creditsDrawn($, on, inNovember(11).getTime(), { spent }, 1);
      expect(drawn.badge).toBe(badge);
      expect(drawn.bar).toBe(bar);
      expect(drawn.colors).toEqual([...colors]);
    });

  // A third of the month is 2 cells, so the notch sits after the 2nd. 67% of the cap is 4 cells: the 2 before the notch in the
  // credits gradient, the 2 past it amber to red. 20% is 1 cell, which stops short of the notch.
  for (const [title, spent, gradient, rest] of [
    ["draws the credits notch after the cells of the month gone, the spent cells past it amber to red", 1000, 2, ["#fbbf24", RED, GREY, GREY, GREY]],
    ["draws the credits notch with the spent cells short of it all in the credits gradient", 300, 1, [GREY, GREY, GREY, GREY, GREY, GREY]],
  ] as const)
    test(title, { options: { usage_lookup: true, credits_length: 7, limit_style: "notch", colors: AS_CREDITS } }, async ($, on) => {
      const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { spent }, 1);
      expect(drawn.bar).toBe("  ▏    ");
      expect(drawn.backgrounds).toEqual([...seven.backgrounds.slice(0, gradient), ...rest]);
      expect(drawn.colors[2]).toBe("#e5e7eb");
    });

  test("leaves the credits bottom lane empty without a billing day, lighting the top lane to the spend alone in the credits gradient", { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
    // 500 of 1500 is 33%, 2 of 7 cells.
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { spent: 500 }, undefined);
    expect(drawn.colors).toEqual([...seven.colors.slice(0, 2), GREY, GREY, GREY, GREY, GREY]);
    expect(drawn.backgrounds).toEqual(Array(7).fill(GREY));
  });

  // A lookup 11 minutes old has no pace, though a third of the month, 2 cells, is known to have gone.
  const STALE = { at: inNovember(11).getTime() - 11 * MINUTE };

  test("keeps the credits bottom lane lit to the month gone, with no amber or red, when the lookup is too old for a pace", { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { ...STALE, spent: 1000 }, 1);
    expect(drawn.colors).toEqual([...seven.colors.slice(0, 4), GREY, GREY, GREY]);
    expect(drawn.backgrounds).toEqual([DIM, DIM, GREY, GREY, GREY, GREY, GREY]);
  });

  test("leaves the credits gauge's cells blank round a dim pipe without a pace", { options: { usage_lookup: true, credits_length: 7, limit_style: "gauge" } }, async ($, on) => {
    const drawn = await creditsDrawn($, on, inNovember(11).getTime(), { ...STALE, spent: 1000 }, 1);
    expect(drawn.bar).toBe("   │   ");
    expect(drawn.colors).toEqual([GREY, GREY, GREY, DIM, GREY, GREY, GREY]);
  });

  test("draws the credits notch lane with no notch without a pace, the spent cells in the credits gradient", { options: { usage_lookup: true, credits_length: 7, limit_style: "notch", colors: AS_CREDITS } }, async ($, on) => {
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), { ...STALE, spent: 1000 }, 1);
    expect(drawn.bar).toBe("       ");
    expect(drawn.backgrounds).toEqual([...seven.backgrounds.slice(0, 4), GREY, GREY, GREY]);
  });

  test("lights every cell of the credits top lane once the cap is reached, though the spend rounds lower", { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
    // 1499 of 1500 is 99.9%, 6 of 7 cells; the lookup says the cap is reached. With no billing day there is no pace to colour any.
    const { credits: drawn, seven } = await besideSeven($, on, START, { spent: 1499, capReached: true }, undefined);
    expect(drawn.colors).toEqual(fullBar(seven.colors));
  });

  test("explains an over-pace cap with when it runs out from now and how long before its reset that is", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // Half the cap spent a third into the 30-day month that began Nov 1 4 PM: at this pace the cap lasts 10 days more.
    const text = await creditsExplained($, on, inNovember(11).getTime(), { spent: 750 }, 1);
    expect(text).toBe("€ at 50%: €7.50 of €15.00 spent, at this pace the cap runs out in 10d0h, 10d0h before it resets on Dec 1 4 PM.");
  });

  test("explains an over-pace cap in tiers down to its badge, share spent, run-out and the reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    expect(await creditsTiers($, on, inNovember(11).getTime(), { spent: 750 }, 1)).toEqual([
      "€ at 50%: €7.50 of €15.00 spent, at this pace the cap runs out in 10d0h, 10d0h before it resets on Dec 1 4 PM.",
      "€ at 50%: €7.50 of €15.00 spent, the cap runs out in 10d0h, 10d0h before it resets on Dec 1 4 PM.",
      "€ 50%: cap out in 10d0h, resets Dec 1 4 PM",
      "€ 50% · out in 10d0h · Dec 1 4 PM",
    ]);
  });

  test("counts the run-out from now, not from the lookup, while the pace is the share of the month gone at the lookup", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // The spend was read 10 days and 5 minutes into the month, so the cap runs out 10 days and 5 minutes after that
    // reading; the clock reads 9 minutes later, which makes it 9d23h56m from now, not 10d0h.
    const at = inNovember(11).getTime() + 5 * MINUTE;
    const text = await creditsExplained($, on, at + 9 * MINUTE, { at, spent: 750 }, 1);
    expect(text).toBe("€ at 50%: €7.50 of €15.00 spent, at this pace the cap runs out in 9d23h, 9d23h before it resets on Dec 1 4 PM.");
  });

  test("explains a cap that runs out within the minute as running out any moment, the time to its reset before it", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // The reading puts the run-out 576 s after it; the clock reads 9 minutes later, so it is 36 s away.
    const now = inNovember(11).getTime();
    const text = await creditsExplained($, on, now, { at: now - 9 * MINUTE, spent: 1499 }, 1);
    expect(text).toBe("€ at 100%: €14.99 of €15.00 spent, at this pace the cap runs out any moment, 20d0h before it resets on Dec 1 4 PM.");
  });

  test("explains a cap that runs out within the minute in tiers down to its badge, share spent, out now and the reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const now = inNovember(11).getTime();
    expect(await creditsTiers($, on, now, { at: now - 9 * MINUTE, spent: 1499 }, 1)).toEqual([
      "€ at 100%: €14.99 of €15.00 spent, at this pace the cap runs out any moment, 20d0h before it resets on Dec 1 4 PM.",
      "€ at 100%: €14.99 of €15.00 spent, the cap runs out any moment, 20d0h before it resets on Dec 1 4 PM.",
      "€ 100%: cap out any moment, resets Dec 1 4 PM",
      "€ 100% · out now · Dec 1 4 PM",
    ]);
  });

  test("explains a cap whose run-out has already passed as running out any moment, with no time to its reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // At 10 minutes old the same run-out is 24 s past.
    const now = inNovember(11).getTime();
    const text = await creditsExplained($, on, now, { at: now - 10 * MINUTE, spent: 1499 }, 1);
    expect(text).toBe("€ at 100%: €14.99 of €15.00 spent, at this pace the cap runs out any moment before it resets on Dec 1 4 PM.");
  });

  // The run-out already passed has no time before the reset; its short and values-only tiers read as one within the minute.
  test("explains a cap whose run-out has already passed in tiers down to its badge, share spent, out now and the reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const now = inNovember(11).getTime();
    expect(await creditsTiers($, on, now, { at: now - 10 * MINUTE, spent: 1499 }, 1)).toEqual([
      "€ at 100%: €14.99 of €15.00 spent, at this pace the cap runs out any moment before it resets on Dec 1 4 PM.",
      "€ at 100%: €14.99 of €15.00 spent, the cap runs out any moment before it resets on Dec 1 4 PM.",
      "€ 100%: cap out any moment, resets Dec 1 4 PM",
      "€ 100% · out now · Dec 1 4 PM",
    ]);
  });

  // Claude Code ends a turn gracefully past the cap: $15.37 of $15.00 is 102%, a third into the month.
  const ABOVE_CAP = { spent: 1537, currency: "USD" };

  test("explains a spend above the cap over its pace and reads it in the gauge's badge", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const now = inNovember(11).getTime();
    stubHint(on, now);
    holding(on, creditsOf({ at: now, ...ABOVE_CAP }), 1);
    await startWithLimits($, on, sevenAfter(now));
    const ui = await mountHint($);
    expect((await creditsTag(ui))?.badge).toBe(" $ 102% ");
    expect(await explanationOf(ui, "credits")).toBe("$ at 102%: $15.37 of $15.00 spent, at this pace the cap runs out any moment before it resets on Dec 1 4 PM.");
    await ui.unmount();
  });

  // The spend above the cap lights every cell it can in each style: 4.8 cells ahead of the month, the last 5 of the 7 over pace
  // in lanes; in the notch lane every cell, the 5 past the notch after the 2nd over pace; the gauge's right side 4 halves.
  test("draws a spend above the cap in lanes with every top-lane cell lit, the last 5 amber to red", { options: { usage_lookup: true, credits_length: 7, limit_style: "lanes", colors: AS_CREDITS } }, async ($, on) => {
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), ABOVE_CAP, 1);
    expect(drawn.colors).toEqual([...seven.colors.slice(0, 2), "#fbbf24", "#f8a12c", "#f58234", "#f2633c", RED]);
    expect(drawn.backgrounds).toEqual([DIM, DIM, GREY, GREY, GREY, GREY, GREY]);
  });

  test("draws a spend above the cap in classic with every top-lane cell lit in the credits gradient", { options: { usage_lookup: true, credits_length: 7, limit_style: "classic", colors: AS_CREDITS } }, async ($, on) => {
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), ABOVE_CAP, 1);
    expect(drawn.colors).toEqual(fullBar(seven.backgrounds));
    expect(drawn.backgrounds).toEqual([DIM, DIM, GREY, GREY, GREY, GREY, GREY]);
  });

  test("draws a spend above the cap in the notch lane with every cell lit, the 5 past the notch amber to red", { options: { usage_lookup: true, credits_length: 7, limit_style: "notch", colors: AS_CREDITS } }, async ($, on) => {
    const { credits: drawn, seven } = await besideSeven($, on, inNovember(11).getTime(), ABOVE_CAP, 1);
    expect(drawn.bar).toBe("  ▏    ");
    expect(drawn.backgrounds).toEqual([...seven.backgrounds.slice(0, 2), "#fbbf24", "#f8a12c", "#f58234", "#f2633c", RED]);
  });

  test("draws a spend above the cap in the gauge reading $ 102%, its right side filled 4 halves", { options: { usage_lookup: true, credits_length: 7, limit_style: "gauge" } }, async ($, on) => {
    const drawn = await creditsDrawn($, on, inNovember(11).getTime(), ABOVE_CAP, 1);
    expect(drawn.badge).toBe(" $ 102% ");
    expect(drawn.bar).toBe("   │██ ");
  });

  test("explains a lookup read just before a billing day, and heard just after it, without a pace and with the next month's reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // The month the spend fell in ended at Nov 1 4 PM: the lookup is 8 minutes old, so fresh, but of the month before.
    const now = inNovember(1, 16, 3).getTime();
    const text = await creditsExplained($, on, now, { at: inNovember(1, 15, 55).getTime() }, 1);
    expect(text).toBe("€ at 67%: €10.11 of €15.00 spent, it resets on Dec 1 4 PM.");
  });

  test("explains the reached cap without a clock when the used-up window has no reset time", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, credits } = capReached(() => []);
    expect(await creditsExplained($, on, now, credits, 17, [{ kind: "seven_day", percentUsed: 100 }])).toBe("€ at 100%: the cap is reached, you can work again when the 7d resets.");
  });

  // The verb before the missing clock stays; the values-only tier drops the ` · ` that led into it.
  test("leaves the clock out of every tier of the reached cap when the used-up window has no reset time", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, credits } = capReached(() => []);
    expect(await creditsTiers($, on, now, credits, 17, [{ kind: "seven_day", percentUsed: 100 }])).toEqual(["€ at 100%: the cap is reached, you can work again when the 7d resets.", "€ at 100%: cap reached, work again when the 7d resets.", "€ 100%: cap reached, 7d resets", "€ 100% · cap"]);
  });

  test("runs a billing month from the billing day at the 7d's local time of day to the next", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // The month began Nov 1 at 9:30 AM, the 7d's time of day: at 9:30 AM on the 11th a third of it has passed.
    const now = inNovember(11, 9, 30).getTime();
    const text = await creditsExplained($, on, now, { spent: 750 }, 1, sevenAfter(now, 9, 30));
    expect(text).toBe("€ at 50%: €7.50 of €15.00 spent, at this pace the cap runs out in 10d0h, 10d0h before it resets on Dec 1 9:30 AM.");
  });

  test("ends a month shorter than the billing day on its last day", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // The billing day is the 31st: the month that began Oct 31 4 PM ends Nov 30, and on Nov 10 a third of it has passed.
    const text = await creditsExplained($, on, inNovember(10).getTime(), { spent: 500 }, 31);
    expect(text).toBe("€ at 33%: at this pace it reaches the cap as it resets on Nov 30 4 PM.");
  });

  test("explains an under-pace cap with what is left when it resets", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // €3.00 spent two thirds into the month: €4.50 by the reset at this pace.
    const text = await creditsExplained($, on, inNovember(21).getTime(), { spent: 300 }, 1);
    expect(text).toBe("€ at 20%: €3.00 of €15.00 spent, at this pace €10.50 is left when it resets on Dec 1 4 PM.");
  });

  // The spec's example for the short tier: €40.00 of €100.00 spent half into the month that began Sep 18 4 PM, €20.00 left
  // at its reset on Oct 18 at this pace.
  test("explains an under-pace cap in tiers down to its badge, share spent, what is left and the reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const now = new Date(new Date(START).getFullYear(), 9, 3, 16).getTime();
    expect(await creditsTiers($, on, now, { spent: 4000, cap: 10_000 }, 18)).toEqual([
      "€ at 40%: €40.00 of €100.00 spent, at this pace €20.00 is left when it resets on Oct 18 4 PM.",
      "€ at 40%: €40.00 of €100.00 spent, €20.00 left when it resets on Oct 18 4 PM.",
      "€ 40%: €20.00 left at Oct 18 4 PM",
      "€ 40% · €20.00 left · Oct 18 4 PM",
    ]);
  });

  test("explains an on-pace cap as reaching the cap as it resets", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const text = await creditsExplained($, on, inNovember(11).getTime(), { spent: 500 }, 1);
    expect(text).toBe("€ at 33%: at this pace it reaches the cap as it resets on Dec 1 4 PM.");
  });

  test("explains an on-pace cap in tiers down to its badge, share spent, on pace and the reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    expect(await creditsTiers($, on, inNovember(11).getTime(), { spent: 500 }, 1)).toEqual(["€ at 33%: at this pace it reaches the cap as it resets on Dec 1 4 PM.", "€ at 33%: on pace to reach the cap on Dec 1 4 PM.", "€ 33%: on pace, resets Dec 1 4 PM", "€ 33% · on pace · Dec 1 4 PM"]);
  });

  test("explains a cap whose lookup is more than 10 minutes old without a pace", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // At START the month that began Oct 17 4 PM is a third gone, and 67% spent would read over pace had the lookup been fresh.
    const text = await creditsExplained($, on, START, { at: START - 11 * MINUTE }, 17);
    expect(text).toBe("€ at 67%: €10.11 of €15.00 spent, it resets on Nov 17 4 PM.");
  });

  test("explains a cap with less than a tenth of the billing month gone without a pace", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    // Two days into the month that began Oct 25 4 PM, 67% spent would read far over pace.
    const text = await creditsExplained($, on, START, {}, 25);
    expect(text).toBe("€ at 67%: €10.11 of €15.00 spent, it resets on Nov 25 4 PM.");
  });

  test("explains a cap without a pace in tiers down to the amounts and the reset", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    expect(await creditsTiers($, on, START, {}, 25)).toEqual(["€ at 67%: €10.11 of €15.00 spent, it resets on Nov 25 4 PM.", "€ at 67%: €10.11 of €15.00 spent, resets Nov 25 4 PM.", "€ 67%: €10.11 of €15.00, resets Nov 25 4 PM", "€10.11/€15.00 · Nov 25 4 PM"]);
  });

  test("names a credits reset later today by its clock alone", { options: { usage_lookup: true, limit_style: "classic" } }, async ($, on) => {
    const now = localAt(0, 10).getTime();
    const text = await creditsExplained($, on, now, {}, new Date(now).getDate());
    expect(text).toBe("€ at 67%: €10.11 of €15.00 spent, it resets on 4 PM.");
  });

  // The cap reached: all of it spent, the clock at 10 AM local on START's day.
  const capReached = (limits: (now: number) => SessionRateLimit[], credits: Partial<StatusCredits> = {}) => {
    const now = localAt(0, 10).getTime();
    return { now, limits: limits(now), credits: { spent: 1500, capReached: true, ...credits } };
  };
  const fiveAt = (percentUsed: number, resetsAt: Date): SessionRateLimit => ({ kind: "five_hour", percentUsed, resetsAt: resetsAt.toISOString() });

  test("explains the reached cap by the 7d's reset when only the 7d is used up", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, limits, credits } = capReached(() => [sevenResettingAt(100, localAt(0, 16)), fiveAt(20, localAt(0, 12))]);
    expect(await creditsExplained($, on, now, credits, 17, limits)).toBe("€ at 100%: the cap is reached, you can work again when the 7d resets at 4 PM.");
  });

  test("explains the reached cap in tiers down to its badge, share spent, cap and the clock", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, limits, credits } = capReached(() => [sevenResettingAt(100, localAt(0, 16)), fiveAt(20, localAt(0, 12))]);
    expect(await creditsTiers($, on, now, credits, 17, limits)).toEqual(["€ at 100%: the cap is reached, you can work again when the 7d resets at 4 PM.", "€ at 100%: cap reached, work again when the 7d resets at 4 PM.", "€ 100%: cap reached, 7d resets 4 PM", "€ 100% · cap · 4 PM"]);
  });

  test("explains the reached cap by the later reset, in the 7d's own form, when both windows are used up", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, limits, credits } = capReached(() => [sevenResettingAt(100, localAt(3, 16)), fiveAt(100, localAt(0, 17))]);
    expect(await creditsExplained($, on, now, credits, 17, limits)).toBe(`€ at 100%: the cap is reached, you can work again when the 7d resets at ${WEEKDAYS[localAt(3, 16).getDay()]} 4 PM.`);
  });

  test("explains the reached cap by the 5h's reset when only the 5h is used up", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, limits, credits } = capReached(() => [fiveAt(100, localAt(0, 17)), sevenResettingAt(20, localAt(3, 16))]);
    expect(await creditsExplained($, on, now, credits, 17, limits)).toBe("€ at 100%: the cap is reached, you can work again when the 5h resets at 5 PM.");
  });

  test("explains the reached cap, not the out-of-credits reason, when the lookup reports both", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const { now, limits, credits } = capReached(() => [sevenResettingAt(100, localAt(0, 16))], { reason: "out_of_credits" });
    expect(await creditsExplained($, on, now, credits, 17, limits)).toBe("€ at 100%: the cap is reached, you can work again when the 7d resets at 4 PM.");
  });

  test("explains the credits without a reset or a pace when the billing day is unknown", { options: { usage_lookup: true, limit_style: "lanes" } }, async ($, on) => {
    expect(await creditsExplained($, on, START, {}, undefined)).toBe("€ at 67%: €10.11 of €15.00 spent.");
  });

  // The shorter tier reads as the full one, so the line shows it once.
  test("explains the credits without a reset in tiers down to the amounts alone", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    expect(await creditsTiers($, on, START, {}, undefined)).toEqual(["€ at 67%: €10.11 of €15.00 spent.", "€ 67%: €10.11 of €15.00", "€10.11/€15.00"]);
  });

  test("keeps the 7d's own reset form beside the credits' date form", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf({ spent: 1500 }), 17);
    await startWithLimits($, on, [sevenResettingAt(100, localAt(3, 16))]);
    const ui = await mountHint($);
    const resets = `${WEEKDAYS[localAt(3, 16).getDay()]} 4 PM`;
    expect(await explanationOf(ui, "limit_7d")).toContain(`it resets at ${resets}.`);
    expect(await explanationOf(ui, "credits")).toContain("on Nov 17 4 PM.");
    await ui.unmount();
  });

  // The spec's example for the shorter tier: EUR, 100% spent, out of credits.
  test("explains an out-of-credits account in tiers down to its badge, share spent and out", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    expect(await creditsTiers($, on, START, { spent: 1500, reason: "out_of_credits" }, 17)).toEqual(["€ at 100%: out of usage credits, buy more to keep going.", "€ at 100%: out of usage credits.", "€ 100%: out of credits", "€ 100% · out"]);
  });

  test("explains an out-of-credits account by its disabled reason in place of a pace", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const text = await creditsExplained($, on, START, { reason: "out_of_credits" }, 17);
    expect(text).toBe("€ at 67%: out of usage credits, buy more to keep going.");
  });

  test("shows a currency the mod has no symbol for by its code", { options: { usage_lookup: true } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf({ currency: "CHF" }));
    await startWithLimits($, on, sevenUsedUp());
    const ui = await mountHint($);
    expect((await creditsTag(ui))?.badge).toBe(" CHF ");
    expect(await explanationOf(ui, "credits")).toBe("CHF at 67%: CHF 10.11 of CHF 15.00 spent.");
    await ui.unmount();
  });

  // The tag draws only with extra usage enabled and a window at 100%: the 7d, the 5h alone, or one a refusal still holds.
  for (const [what, credits, limits, rejected, drawn] of [
    ["enabled and the 7d at 100%", creditsOf(), sevenUsedUp(), undefined, true],
    ["enabled and the 5h alone at 100%", creditsOf(), fiveUsedUp(), undefined, true],
    ["enabled and a refusal on the 7d that has not reset, the 7d reading 60%", creditsOf(), [sevenResettingAt(60, localAt(3, 16))], { seven_day: START + 3_600_000 }, true],
    ["enabled and the 7d at 80% and the 5h at 40%", creditsOf(), [sevenResettingAt(80, localAt(2, 16)), { kind: "five_hour", percentUsed: 40, resetsAt: localAt(0, 23, 59).toISOString() }], undefined, false],
    ["not enabled and the 7d at 100%", creditsOf({ enabled: false }), sevenUsedUp(), undefined, false],
  ] as const)
    test(`${drawn ? "draws" : "draws no"} credits tag with extra usage ${what}`, { options: { usage_lookup: true, credits_length: 7 } }, async ($, on) => {
      stubHint(on, START);
      holding(on, credits, 17, rejected);
      await startWithLimits($, on, [...limits]);
      const ui = await mountHint($);
      expect(await creditsTag(ui)).toEqual(drawn ? { badge: " € ", bar: "BBTT___" } : undefined);
      await ui.unmount();
    });

  // A home whose transcripts hold one row, a refusal, which the scan for refusals finds.
  const holdingRefusal = (on: On, row: object) => {
    on("env.get", ($, e) => ({ value: e.name === "HOME" ? "/home/u" : undefined }));
    on("process.run", (_$, e) => ({ value: { exitCode: e.argv[0] === "sh" ? 0 : 1, stdout: e.argv[0] === "sh" ? `${JSON.stringify(row)}\n` : "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } }));
  };

  // The intervals in which a window read 100%. A session starts at `T` with the readings given; each later `hear` moves the
  // clock on, then a response brings the next readings, which the polls in between read as well. The resets are seconds
  // from the start, so the clock crosses them in a few frames.
  const usedUpTest = async ($: Engine, on: On, first: SessionRateLimit[]) => {
    const limits = [...first];
    let recorded: unknown;
    on("state.set", { plugin: "cockpit", key: "usedUp" }, ($, e, next) => {
      recorded = e.value;
      return next(e);
    });
    on("session.measure", (_$, e) => ({ changed: e.changed }));
    await startWithLimits($, on, limits);
    const clock = clockOn(on);
    return {
      hear: async (next: SessionRateLimit[], after = 0) => {
        await clock.advance(after);
        limits.splice(0, limits.length, ...next);
        await $.session.measure({ context: { window: 1_000_000 }, rateLimits: next, changed: ["rateLimits"] });
        // The polls the advance let through finish their readings before the test goes on.
        await clock.settle();
      },
      intervals: () => recorded,
    };
  };
  const windowAt = (T: number, kind: "seven_day" | "five_hour", percentUsed: number, resetsIn: number): SessionRateLimit => ({ kind, percentUsed, resetsAt: new Date(T + resetsIn).toISOString() });

  test("opens an interval at the first reading in which a window reads 100%", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    const run = await usedUpTest($, on, [windowAt(T, "seven_day", 100, 3_600_000), windowAt(T, "five_hour", 20, 3_600_000)]);
    // The session start leaves background reads running; they finish before the test ends.
    await clockOn(on).settle();
    expect(await run.intervals()).toEqual([{ from: T }]);
  });

  test("ends the interval at the reset of the only window at 100%, when the next reading shows none", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    const run = await usedUpTest($, on, [windowAt(T, "five_hour", 100, 3_500), windowAt(T, "seven_day", 40, 3_600_000)]);
    await run.hear([windowAt(T, "five_hour", 30, 18_000_000), windowAt(T, "seven_day", 40, 3_600_000)], 6_000);
    expect(run.intervals()).toEqual([{ from: T, to: T + 3_500 }]);
  });

  test("keeps the interval open after the 5h resets while the 7d still reads 100%, and ends it at the 7d's reset", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    const run = await usedUpTest($, on, [windowAt(T, "five_hour", 100, 3_500), windowAt(T, "seven_day", 100, 9_500)]);
    await run.hear([windowAt(T, "five_hour", 20, 18_000_000), windowAt(T, "seven_day", 100, 9_500)], 6_000);
    expect(run.intervals()).toEqual([{ from: T }]);
    await run.hear([windowAt(T, "five_hour", 20, 18_000_000), windowAt(T, "seven_day", 5, 604_800_000)], 6_000);
    expect(run.intervals()).toEqual([{ from: T, to: T + 9_500 }]);
  });

  test("ends the interval at the first reading in which no window reads 100%, when no reset came first", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    const run = await usedUpTest($, on, [windowAt(T, "seven_day", 100, 3_600_000)]);
    await run.hear([windowAt(T, "seven_day", 90, 3_600_000)], 1_000);
    expect(run.intervals()).toEqual([{ from: T, to: T + 1_000 }]);
  });

  // The 7d reads 80%, but a transcript holds a refusal on it that resets in an hour: the first poll after the scan opens an interval.
  test("counts a refusal that has not reset as a window at 100% in an interval", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    holdingRefusal(on, { type: "assistant", apiError: "usage_limit_reached", quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor((T + 3_600_000) / 1000) } });
    const run = await usedUpTest($, on, [windowAt(T, "seven_day", 80, 3_600_000)]);
    await run.hear([windowAt(T, "seven_day", 80, 3_600_000)], 2_000);
    expect(run.intervals()).toEqual([{ from: T + 2_000 }]);
  });

  // The module loads again at a later start of the same session: what the state holds stands, and the session was first seen at T.
  test("records when the session was first seen once, and keeps the intervals across a reload of the module", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    let seen: unknown[] = [];
    on("state.set", { plugin: "cockpit", key: "seenAt" }, ($, e, next) => {
      seen = [...seen, e.value];
      return next(e);
    });
    const run = await usedUpTest($, on, [windowAt(T, "five_hour", 100, 3_500)]);
    expect(seen).toEqual([T]);
    await run.hear([windowAt(T, "five_hour", 30, 18_000_000)], 6_000);
    expect(run.intervals()).toEqual([{ from: T, to: T + 3_500 }]);
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    await run.hear([windowAt(T, "five_hour", 100, 18_000_000)], 1_000);
    expect(seen).toEqual([T]);
    expect(run.intervals()).toEqual([{ from: T, to: T + 3_500 }, { from: T + 7_000 }]);
  });

  // The model answers a main-session request with usage; `reply` sends one through the mod, as a turn's step.
  const modelReply = (e: { turnId: string; index: number }) => ({ turnId: e.turnId, index: e.index, answer: "", toolUses: [], stopReason: "end_turn" as const, usage: { model: "claude-opus-5-5", input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
  const answering = (on: On) =>
    on("turn.step", async function* (_$, e) {
      return modelReply(e);
    });
  const reply = async ($: Engine, agentId?: string) => {
    for await (const _chunk of $.turn.step({ turnId: "t1", index: 0, model: "claude-opus-5-5", messageCount: 1, agentId })) {
      // The chunks are not read; the step's end is.
    }
  };

  // With usage_lookup off nothing says whether the work goes on past a used-up 7d, but a response that came after the 7d ran
  // out and still reads it at 100% does. The 5h then draws as a normal window: 10% with 60% of its window gone is on pace, ~67% unused.
  test("leaves the 5h not paused, drawn with its pace, when a later response still reads the 7d at 100% and the interval opened earlier", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    answering(on);
    const first = [SEVEN_USED_UP, reading("five_hour", 10, 0.6)];
    const run = await usedUpTest($, on, first);
    await clockOn(on).advance(1_000);
    await reply($);
    await run.hear(first);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).not.toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: at this pace it resets at ${CLOCK} with ~\\d+% unused\\.$`));
    await ui.unmount();
  });

  // A reply is stamped when it arrives. This one takes half a second, and the 7d reads 100% in limits that come a quarter in,
  // so the interval opened before the reply arrived: the reply counts as a later response.
  const slowReply = (on: On) => {
    const clock = clockOn(on);
    on("turn.step", async function* (_$, e) {
      await clock.sleep(500);
      return modelReply(e);
    });
    return clock;
  };
  test("counts a reply that arrives after a later reading of the 7d at 100% as a later response, leaving the 5h not paused", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const clock = slowReply(on);
    const run = await usedUpTest($, on, [{ ...SEVEN_USED_UP, percentUsed: 80 }, reading("five_hour", 10, 0.6)]);
    const answered = reply($);
    await clock.advance(250);
    await run.hear([SEVEN_USED_UP, reading("five_hour", 10, 0.6)]);
    await clock.advance(250);
    await answered;
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).not.toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: at this pace it resets at ${CLOCK} with ~\\d+% unused\\.$`));
    await ui.unmount();
  });

  // The single response that brings the 7d to 100% used it up. Its limits arrive after the reply is stamped, so no reply
  // came after the interval opened.
  test("keeps the 5h paused after a single response that reads the 7d at 100%", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const clock = slowReply(on);
    const run = await usedUpTest($, on, [{ ...SEVEN_USED_UP, percentUsed: 80 }, reading("five_hour", 10, 0.6)]);
    const answered = reply($);
    await clock.advance(500);
    await answered;
    await run.hear([SEVEN_USED_UP, reading("five_hour", 10, 0.6)], 100);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: it is paused until the 7d resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // The 5h at 100% opened the interval; the reply left the 7d at 80%, and only a later poll reads it at 100%. A poll is not a
  // response, so the reply did not see the 7d at 100% and the 5h stays paused.
  test("keeps the 5h paused when the 7d reads 100% in the current reading but read less in the reply's", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    answering(on);
    const T = clockOn(on).now();
    const run = await usedUpTest($, on, [windowAt(T, "five_hour", 100, HOUR), windowAt(T, "seven_day", 80, 52.5 * HOUR)]);
    await clockOn(on).advance(1_000);
    await reply($);
    await run.hear([reading("five_hour", 10, 0.6), SEVEN_USED_UP]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    await ui.unmount();
  });

  // The readings of the test above, and a refusal on the 7d another session met `refusedAfter` ms after the start, in that
  // session's transcript, as a transcript row holds it: its own timestamp, and the rate-limit info under apiErrorParams.
  const workWentOn = async ($: Engine, on: On, refusedAfter: number) => {
    answering(on);
    const T = clockOn(on).now();
    holdingRefusal(on, {
      type: "assistant",
      timestamp: new Date(T + refusedAfter).toISOString(),
      apiError: "usage_limit_reached",
      apiErrorParams: { rate_limit_info: { rateLimitType: "seven_day", resetsAt: Math.floor((T + 52.5 * HOUR) / 1000), overageStatus: "rejected", overageDisabledReason: "out_of_credits" } },
    });
    const first = [SEVEN_USED_UP, reading("five_hour", 10, 0.6)];
    const run = await usedUpTest($, on, first);
    await clockOn(on).advance(1_000);
    await reply($);
    await run.hear(first);
    return mountHint($);
  };

  test("keeps the 5h paused when a refusal on the 7d is newer than the reply that showed work going on", { options: { limit_style: "gauge", usage_lookup: false } }, async ($, on) => {
    stubHint(on, START);
    const ui = await workWentOn($, on, 2_000);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: it is paused until the 7d resets at ${CLOCK}, usage credits were not available at the last refusal\\.$`));
    await ui.unmount();
  });

  test("does not count a refusal on the 7d older than the reply against the work going on", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const ui = await workWentOn($, on, 500);
    expect((await limitTagOf(ui, "five_hour")).bar).not.toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: at this pace it resets at ${CLOCK} with ~\\d+% unused\\.$`));
    await ui.unmount();
  });

  test("keeps when the refusal on the 7d came, with what its rate-limit info says of extra usage", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    let kept: unknown;
    on("state.set", { plugin: "cockpit", key: "refusals" }, ($, e, next) => {
      kept = e.value;
      return next(e);
    });
    const ui = await workWentOn($, on, 2_000);
    expect(kept).toEqual({ seven_day: { at: T + 2_000, overageStatus: "rejected", overageDisabledReason: "out_of_credits" } });
    await ui.unmount();
  });

  // A row with both a quota limits object and rate-limit info: the quota limits row is read whole, so the reason the rate-limit
  // info holds is not mixed into it, and `rejected` still holds the reset in ms.
  test("keeps the refusal's overage fields from its quota limits row alone, and leaves rejected as the resets", async ($, on) => {
    stubHint(on, START);
    const T = clockOn(on).now();
    const resetsAt = Math.floor((T + 52.5 * HOUR) / 1000);
    let refusals: unknown;
    let rejected: unknown;
    on("state.set", { plugin: "cockpit", key: "refusals" }, ($, e, next) => {
      refusals = e.value;
      return next(e);
    });
    on("state.set", { plugin: "cockpit", key: "rejected" }, ($, e, next) => {
      rejected = e.value;
      return next(e);
    });
    holdingRefusal(on, {
      type: "assistant",
      timestamp: new Date(T + 2_000).toISOString(),
      apiError: "usage_limit_reached",
      quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt, overageStatus: "rejected" },
      apiErrorParams: { rate_limit_info: { rateLimitType: "seven_day", resetsAt, overageStatus: "allowed", overageDisabledReason: "org_level_disabled" } },
    });
    await startWithLimits($, on, [SEVEN_USED_UP]);
    await clockOn(on).settle();
    expect(refusals).toEqual({ seven_day: { at: T + 2_000, overageStatus: "rejected" } });
    expect(rejected).toEqual({ seven_day: resetsAt * 1000 });
  });

  // A refusal on the 7d that resets at `resetsAt`, with the extra-usage fields given, in a transcript the scan finds. The session
  // hears the 7d at 100% as well, so the texts under test are those of a window both used up and refused on.
  const refusedWith = async ($: Engine, on: On, limits: SessionRateLimit[], overage: Record<string, string>, resetsAt = localAt(1, 16), credits?: StatusCredits, kind = "seven_day") => {
    stubHint(on, START);
    if (credits) lookupSays(on, credits);
    holdingRefusal(on, {
      type: "assistant",
      timestamp: new Date(START).toISOString(),
      apiError: "usage_limit_reached",
      apiErrorParams: { rate_limit_info: { rateLimitType: kind, resetsAt: Math.floor(resetsAt.getTime() / 1000), ...overage } },
    });
    await startWithLimits($, on, limits);
    const ui = await mountHint($);
    await caughtUp(on, ui);
    return ui;
  };
  const REJECTED = { overageStatus: "rejected" };
  const NOT_AVAILABLE = "usage credits were not available at the last refusal";

  test("explains the 7d at 100% as used up with credits not available at the last refusal, when the refusal carried overageStatus rejected", async ($, on) => {
    const resetsAt = localAt(1, 16);
    const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt)], REJECTED, resetsAt);
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: used up, ${NOT_AVAILABLE}, it resets at ${named(resetsAt, "4 PM")}.`);
    await ui.unmount();
  });

  test("explains the paused 5h as waiting for the 7d, with credits not available at the last refusal", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const five = reading("five_hour", 40, 0.4);
    const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt), five], REJECTED, resetsAt);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 40%: it is paused until the 7d resets at ${named(resetsAt, "4 PM")}, ${NOT_AVAILABLE}.`);
    await ui.unmount();
  });

  test("reads the classic 5h's ordinary sentence after a refusal on the 7d with credits not available", { options: { limit_style: "classic" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const fiveResetsAt = localAt(1, 10);
    const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt), { kind: "five_hour", percentUsed: 40, resetsAt: fiveResetsAt.toISOString() }], REJECTED, resetsAt);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 40%: it resets at ${named(fiveResetsAt, "10 AM")}.`);
    await ui.unmount();
  });

  // The refusal as the API sent it on 2026-12-10 to a seat whose organization has usage credits off, the 7d last heard at 20%.
  test("counts a seven_day_overage_included refusal as one on the 7d, and draws no window of that name", async ($, on) => {
    const resetsAt = localAt(1, 16);
    const ui = await refusedWith($, on, [sevenResettingAt(20, resetsAt)], { ...REJECTED, overageDisabledReason: "org_level_disabled" }, resetsAt, undefined, "seven_day_overage_included");
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: used up, ${NOT_AVAILABLE} (your organization has them off), it resets at ${named(resetsAt, "4 PM")}.`);
    expect(await ui.find({ type: "Text", text: "seven_day_overage_included 100%" })).toBeUndefined();
    await ui.unmount();
  });

  for (const [reason, said] of [
    ["org_level_disabled", " (your organization has them off)"],
    ["org_level_disabled_until", ""],
    ["out_of_credits", ""],
  ] as const) {
    test(`prints ${said === "" ? "no reason" : "the organization's reason"} in both texts for the refusal's overageDisabledReason ${reason}`, { options: { limit_style: "gauge" } }, async ($, on) => {
      const resetsAt = localAt(1, 16);
      const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 40, 0.4)], { ...REJECTED, overageDisabledReason: reason }, resetsAt);
      const clock = named(resetsAt, "4 PM");
      expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: used up, ${NOT_AVAILABLE}${said}, it resets at ${clock}.`);
      expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 40%: it is paused until the 7d resets at ${clock}, ${NOT_AVAILABLE}${said}.`);
      await ui.unmount();
    });
  }

  // After a refusal with the option off, no limit text and no other tag's text points at switching the option on. The refusal
  // texts do name usage credits, so the check is for the option and for switching it on.
  test("never mentions the usage_lookup option or switching it on in any tag or explanation after a refusal with it off", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 40, 0.4)], { ...REJECTED, overageDisabledReason: "org_level_disabled" }, resetsAt);
    const texts = [...(await ui.findAll({ type: "Text" })).map(flat), ...(await explanationsIn(ui)).map(flat)].join(" ");
    expect(texts).toContain(NOT_AVAILABLE);
    expect(texts).not.toMatch(/lookup|switch|turn(?:ed)? on|enable/i);
    await ui.unmount();
  });

  // A reply counts as work going on past a refusal only when its request went out after the refusal (Q202 a). This request goes
  // out at the start, a refusal on the 7d comes a quarter second in, and the reply arrives half a second in, still reading
  // the 7d at 100%: it was in flight at the refusal, so the 5h stays paused and the refusal text shows.
  test("keeps the 5h paused, with the refusal text, when the reply that still read the 7d at 100% was sent before the refusal", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const clock = slowReply(on);
    holdingRefusal(on, {
      type: "assistant",
      timestamp: new Date(START + 250).toISOString(),
      apiError: "usage_limit_reached",
      apiErrorParams: { rate_limit_info: { rateLimitType: "seven_day", resetsAt: Math.floor((START + 52.5 * HOUR) / 1000), overageStatus: "rejected" } },
    });
    const limits = [SEVEN_USED_UP, reading("five_hour", 10, 0.6)];
    const run = await usedUpTest($, on, limits);
    const answered = reply($);
    await clock.advance(500);
    await answered;
    await run.hear(limits);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 10%: it is paused until the 7d resets at ${CLOCK}, ${NOT_AVAILABLE}\\.$`));
    expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 100%: used up, ${NOT_AVAILABLE}, it resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // Both windows at 100% with the 5h resetting last: each text names that later reset, and the paused 5h's refusal sentence is
  // the 7d's, which pauses it.
  test("names the 5h's later reset in both refusal texts when the 5h at 100% resets after the refused 7d", { options: { limit_style: "gauge" } }, async ($, on) => {
    const sevenResetsAt = localAt(1, 16);
    const fiveResetsAt = localAt(1, 17);
    const ui = await refusedWith($, on, [sevenResettingAt(100, sevenResetsAt), { kind: "five_hour", percentUsed: 100, resetsAt: fiveResetsAt.toISOString() }], REJECTED, sevenResetsAt);
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: used up, ${NOT_AVAILABLE}, it resets at ${named(fiveResetsAt, "5 PM")}.`);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: it is paused until the 7d and the 5h reset at ${named(fiveResetsAt, "5 PM")}, ${NOT_AVAILABLE}.`);
    await ui.unmount();
  });

  // A refusal whose reset has passed is no longer in force: the 7d reads 100% only from a response, and neither text cites the refusal.
  test("reads no refusal text when the refusal on the 7d has reset and a response still reads the 7d at 100%", { options: { limit_style: "gauge" } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 40, 0.4)], REJECTED, new Date(START - HOUR));
    expect(await explanationOf(ui, "limit_7d")).not.toContain("last refusal");
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 40%: it is paused until the 7d resets at ${named(resetsAt, "4 PM")}.`);
    await ui.unmount();
  });

  // The 5h at 100% with the 7d not used up is not paused; its own refusal explains it. Classic reads the ordinary sentence.
  for (const [style, words] of [
    ["gauge", (at: Date) => `used up, ${NOT_AVAILABLE}, it resets at ${named(at, "10 AM")}.`],
    ["classic", (at: Date) => `it resets at ${named(at, "10 AM")}.`],
  ] as const) {
    test(`reads the ${style} 5h at 100% as ${style === "gauge" ? "used up with credits not available at its own last refusal" : "its ordinary sentence"}, the 7d not used up`, { options: { limit_style: style } }, async ($, on) => {
      const fiveResetsAt = localAt(1, 10);
      const ui = await refusedWith($, on, [sevenResettingAt(50, localAt(3, 16)), { kind: "five_hour", percentUsed: 100, resetsAt: fiveResetsAt.toISOString() }], REJECTED, fiveResetsAt, undefined, "five_hour");
      expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: ${words(fiveResetsAt)}`);
      await ui.unmount();
    });
  }

  // The refusal texts are for a session with no lookup result: a lookup that answered, here the cap reached, says what the 7d and
  // the 5h read instead, and the refusal's own fields are not read.
  test("reads neither refusal text when the lookup answered that the cap is reached", { options: { limit_style: "gauge", usage_lookup: true } }, async ($, on) => {
    const resetsAt = localAt(1, 16);
    const ui = await refusedWith($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 40, 0.4)], REJECTED, resetsAt, creditsOf({ capReached: true }));
    expect(await explanationOf(ui, "limit_7d")).not.toContain("last refusal");
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 40%: it is paused until the 7d resets at ${named(resetsAt, "4 PM")}.`);
    await ui.unmount();
  });

  // Work went on past the refusal when a reply to a request sent after it still read the 7d at 100%: the went-on text wins over the
  // refusal's, though the refusal carried rejected (Q201 a), and the 5h is not paused.
  test("reads the went-on text, not the refusal text, when work went on past a refusal that carried rejected", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const ui = await workWentOn($, on, 500);
    expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 100%: used up, work goes on until it resets at ${CLOCK}\\.$`));
    expect(await explanationOf(ui, "limit_5h")).not.toMatch(/paused|usage credits/);
    await ui.unmount();
  });

  // k is 0.05 from the first two readings (the 7d 99% to 99.5% over the 5h's 10% to 20%), the 7d reads 100% from the third on,
  // and the fourth comes after a reply. Bounded by the 7d the 5h's target would be its own 20%; while work goes on it is
  // 100%, and 20% with 2 of its 5 hours gone is half the pace of that target: ~50% unused, and the 7d not named.
  test("sets the 5h target to 100% with k measured while work goes on past the 7d, and names no 7d in its explanation", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    answering(on);
    const T = clockOn(on).now();
    const windows = (five: number, seven: number) => [windowAt(T, "five_hour", five, 3 * HOUR), windowAt(T, "seven_day", seven, DAYS_3)];
    const run = await usedUpTest($, on, windows(10, 99));
    await run.hear(windows(20, 99.5));
    await run.hear(windows(20, 100));
    await clockOn(on).advance(1_000);
    await reply($);
    await run.hear(windows(20, 100));
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 20%: at this pace it resets at ${CLOCK} with ~(?:49|50)% unused\\.$`));
    await ui.unmount();
  });

  // The limits are read at the start, a reply comes a second later, and the same limits are read again: work went on.
  const afterWorkWentOn = async ($: Engine, on: On, limits: SessionRateLimit[], credits?: StatusCredits) => {
    stubHint(on, START);
    if (credits) lookupSays(on, credits);
    answering(on);
    const run = await usedUpTest($, on, limits);
    await clockOn(on).advance(1_000);
    await reply($);
    await run.hear(limits);
    return mountHint($);
  };
  const named = (at: Date, hour: string) => `${WEEKDAYS[at.getDay()]} ${hour}`;

  test("explains the 7d at 100% as used up with work going on, without naming credits, when no lookup says so", async ($, on) => {
    const resetsAt = localAt(1, 16);
    const ui = await afterWorkWentOn($, on, [sevenResettingAt(100, resetsAt), reading("five_hour", 10, 0.6)]);
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: used up, work goes on until it resets at ${named(resetsAt, "4 PM")}.`);
    await ui.unmount();
  });

  // Both at 100% with work going on: each text names the latest reset of the two, and a limit's own only when it is that one.
  test("names the 5h's later reset in both texts when the 5h at 100% resets after the 7d, with work going on", { options: { limit_style: "gauge" } }, async ($, on) => {
    const fiveResetsAt = localAt(1, 15);
    const ui = await afterWorkWentOn($, on, [sevenResettingAt(100, localAt(1, 10)), { kind: "five_hour", percentUsed: 100, resetsAt: fiveResetsAt.toISOString() }]);
    const words = `used up, work goes on until it resets at ${named(fiveResetsAt, "3 PM")}.`;
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: ${words}`);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: ${words}`);
    await ui.unmount();
  });

  test("names the 7d's later reset in both texts when the 7d resets after the 5h at 100%, with work going on", { options: { limit_style: "gauge" } }, async ($, on) => {
    const sevenResetsAt = localAt(1, 16);
    const ui = await afterWorkWentOn($, on, [sevenResettingAt(100, sevenResetsAt), { kind: "five_hour", percentUsed: 100, resetsAt: localAt(1, 10).toISOString() }]);
    const words = `used up, work goes on until it resets at ${named(sevenResetsAt, "4 PM")}.`;
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: ${words}`);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: ${words}`);
    await ui.unmount();
  });

  // Classic does not pause the 5h, so at 100% it reads its ordinary sentence; the 7d reads used up all the same.
  test("reads the classic 5h at 100% as its ordinary sentence and the 7d as used up, with work going on", async ($, on) => {
    const fiveResetsAt = localAt(1, 10);
    const sevenResetsAt = localAt(1, 16);
    const ui = await afterWorkWentOn($, on, [sevenResettingAt(100, sevenResetsAt), { kind: "five_hour", percentUsed: 100, resetsAt: fiveResetsAt.toISOString() }]);
    expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: used up, work goes on until it resets at ${named(sevenResetsAt, "4 PM")}.`);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: it resets at ${named(fiveResetsAt, "10 AM")}.`);
    await ui.unmount();
  });

  // The paused 5h at 100% too names the latest reset of the limits at 100%: the 5h's own when it is the latest, and says so.
  test("names the 5h's later reset when the paused 5h at 100% resets after the 7d", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const fiveResetsAt = localAt(1, 15);
    await startWithLimits($, on, [sevenResettingAt(100, localAt(1, 10)), { kind: "five_hour", percentUsed: 100, resetsAt: fiveResetsAt.toISOString() }]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: it is paused until the 7d and the 5h reset at ${named(fiveResetsAt, "3 PM")}.`);
    await ui.unmount();
  });

  test("names the 7d's later reset when the 7d resets after the paused 5h at 100%", { options: { limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    const sevenResetsAt = localAt(1, 16);
    await startWithLimits($, on, [sevenResettingAt(100, sevenResetsAt), { kind: "five_hour", percentUsed: 100, resetsAt: localAt(1, 10).toISOString() }]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: it is paused until the 7d resets at ${named(sevenResetsAt, "4 PM")}.`);
    await ui.unmount();
  });

  // Credits cover a used-up window: the lookup says extra usage is enabled, the cap is not reached and the credits are not out.

  test("draws the 5h lanes with a pace and no pause while credits cover the used-up 7d", { options: { usage_lookup: true, limit_style: "lanes" } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf(), 17);
    await startWithLimits($, on, [SEVEN_USED_UP, FIVE_AT_40]);
    const ui = await mountHint($);
    const tag = await limitTagOf(ui, "five_hour");
    expect([...tag.colors, ...tag.backgrounds]).not.toEqual(Array(20).fill(GREY));
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 40%: at this pace it reaches its target as it resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  // k is 0.05 from the first two readings. The third reads the 7d at 100%, which resets after the 5h window ends. Bounded by the
  // 7d the 5h's target would be its own 20%; with credits covering the 7d it is 100%, and 20% with 2 of its 5 hours gone is
  // half the pace of that target: ~50% unused, and the 7d not named.
  test("sets the 5h target to 100% with k measured while credits cover the 7d, and names no 7d in its explanation", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf(), 17);
    await fedReadings($, on, [
      [10, 3 * HOUR, 99, DAYS_3],
      [20, 3 * HOUR, 99.5, DAYS_3],
      [20, 3 * HOUR, 100, DAYS_3],
    ]);
    const ui = await mountHint($);
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 20%: at this pace it resets at ${CLOCK} with ~(?:49|50)% unused\\.$`));
    await ui.unmount();
  });

  // The clock is at noon, the 7d resets at 4 PM and the 5h at 5 PM, both later today; the lookup is the given credits.
  const explainedAtNoon = async ($: Engine, on: On, credits: StatusCredits, limits: SessionRateLimit[], tag: string) => {
    stubHint(on, localAt(0, 12).getTime());
    holding(on, credits, 17);
    await startWithLimits($, on, limits);
    const ui = await mountHint($);
    const text = await explanationOf(ui, tag);
    await ui.unmount();
    return text;
  };

  for (const style of ["gauge", "lanes", "notch", "classic"] as const) {
    test(`reads the used-up 7d as covered by usage credits in ${style}`, { options: { usage_lookup: true, limit_style: style } }, async ($, on) => {
      expect(await explainedAtNoon($, on, creditsOf(), [sevenResettingAt(100, localAt(0, 16)), fiveAt(40, localAt(0, 17))], "limit_7d")).toBe("7d at 100%: used up, usage credits cover you until it resets at 4 PM.");
    });

    test(`reads the 5h at 100% with the 7d at 60% as covered by usage credits in ${style}`, { options: { usage_lookup: true, limit_style: style } }, async ($, on) => {
      expect(await explainedAtNoon($, on, creditsOf(), [sevenResettingAt(60, localAt(3, 16)), fiveAt(100, localAt(0, 17))], "limit_5h")).toBe("5h at 100%: used up, usage credits cover you until it resets at 5 PM.");
    });
  }

  test("reads a 5h at 0% with no pace yet as its ordinary sentence while credits cover the 7d", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    expect(await explainedAtNoon($, on, creditsOf(), [sevenResettingAt(100, localAt(0, 16)), fiveAt(0, localAt(0, 17))], "limit_5h")).toBe("5h at 0%: it resets at 5 PM.");
  });

  // Both at 100%, covered: each text names the later of the two resets, a limit's own only when it is that one.
  for (const [what, sevenHour, fiveHour, clock] of [
    ["the 7d resets later", 20, 17, "8 PM"],
    ["the 5h resets later", 16, 17, "5 PM"],
  ] as const)
    test(`names the later reset in both covered texts when both windows are at 100% and ${what}`, { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
      stubHint(on, localAt(0, 12).getTime());
      holding(on, creditsOf(), 17);
      await startWithLimits($, on, [sevenResettingAt(100, localAt(0, sevenHour)), fiveAt(100, localAt(0, fiveHour))]);
      const ui = await mountHint($);
      const words = `used up, usage credits cover you until it resets at ${clock}.`;
      expect(await explanationOf(ui, "limit_7d")).toBe(`7d at 100%: ${words}`);
      expect(await explanationOf(ui, "limit_5h")).toBe(`5h at 100%: ${words}`);
      await ui.unmount();
    });

  test("pauses the 5h gauge again, and says it is paused until the 7d resets, when the lookup reports the cap reached", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    stubHint(on, START);
    holding(on, creditsOf({ spent: 1500, capReached: true }), 17);
    await startWithLimits($, on, [SEVEN_USED_UP, FIVE_AT_40]);
    const ui = await mountHint($);
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    expect(await explanationOf(ui, "limit_5h")).toMatch(new RegExp(`^5h at 40%: it is paused until the 7d resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  for (const [what, credits] of [
    ["credits off", creditsOf({ enabled: false })],
    ["out of credits", creditsOf({ reason: "out_of_credits" })],
  ] as const)
    test(`pauses the 5h again and reads the 7d as it did before, with no mention of credits, when the lookup reports ${what}`, { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
      stubHint(on, localAt(0, 12).getTime());
      holding(on, credits, 17);
      await startWithLimits($, on, [sevenResettingAt(100, localAt(0, 16)), fiveAt(40, localAt(0, 17))]);
      const ui = await mountHint($);
      expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
      expect(await explanationOf(ui, "limit_5h")).toBe("5h at 40%: it is paused until the 7d resets at 4 PM.");
      expect(await explanationOf(ui, "limit_7d")).toBe("7d at 100%: at this pace it reaches its target as it resets at 4 PM.");
      await ui.unmount();
    });

  // Work went on past the used-up 7d, with no lookup to say so: as the tests above, the 5h is not paused. A lookup that answered
  // takes the place of that guess, whichever way it answered.
  test("reads the covered 7d as covered by credits, not as work going on, when the lookup says credits cover it and work went on", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const ui = await afterWorkWentOn($, on, [SEVEN_USED_UP, reading("five_hour", 10, 0.6)], creditsOf());
    expect(await explanationOf(ui, "limit_7d")).toMatch(new RegExp(`^7d at 100%: used up, usage credits cover you until it resets at ${CLOCK}\\.$`));
    await ui.unmount();
  });

  test("keeps the 5h paused when the lookup reports the cap reached, though work went on past the 7d", { options: { usage_lookup: true, limit_style: "gauge" } }, async ($, on) => {
    const ui = await afterWorkWentOn($, on, [SEVEN_USED_UP, reading("five_hour", 10, 0.6)], creditsOf({ spent: 1500, capReached: true }));
    expect((await limitTagOf(ui, "five_hour")).bar).toBe("     │     ");
    await ui.unmount();
  });

  // The automatic handoff, compaction and keep-warm pings wait on no window that usage credits cover, the 7d or the 5h.
  const SEVEN_100: SessionRateLimit = { kind: "seven_day", percentUsed: 100 };
  const FIVE_100: SessionRateLimit = { kind: "five_hour", percentUsed: 100 };
  const SEVEN_60: SessionRateLimit = { kind: "seven_day", percentUsed: 60 };

  test("runs the handoff with the 7d at 100% while credits cover it", { options: { usage_lookup: true } }, async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [SEVEN_100], credits: creditsOf() })).toEqual(["cockpit:handoff"]);
  });

  test("runs the handoff with the 5h at 100% and the 7d at 60% while credits cover the 5h", { options: { usage_lookup: true } }, async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [FIVE_100, SEVEN_60], credits: creditsOf() })).toEqual(["cockpit:handoff"]);
  });

  // Credits pay for a window at 100%, not for one nearly there: the 5h at 98% still holds the handoff.
  test("runs no handoff with the 5h at 98% while credits are paying", { options: { usage_lookup: true } }, async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [{ kind: "five_hour", percentUsed: 98 }], credits: creditsOf() })).toEqual([]);
  });

  // The credits in the state are those of an earlier session with the option on: with it off, no lookup speaks for the window.
  test("runs no handoff with the 7d at 100% when usage_lookup is off, though the state holds credits that cover it", { options: { usage_lookup: false } }, async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [SEVEN_100], credits: creditsOf() })).toEqual([]);
  });

  test("pings the cache and then runs the handoff with the 7d at 100% while credits cover it", { options: { usage_lookup: true, keep_warm_pings: 2 } }, async ($, on) => {
    expect(await handoffRuns($, on, { rateLimits: [SEVEN_100], credits: creditsOf(), after: 14 })).toEqual(["ping", "ping", "cockpit:handoff"]);
  });

  test("compacts with the 7d at 100% while credits cover it", { options: { usage_lookup: true, auto_compact: true } }, async ($, on) => {
    expect(await compactionRuns($, on, 190_000, [], [SEVEN_100], creditsOf())).toEqual(["compact"]);
  });

  for (const [what, credits] of [
    ["the cap reached", creditsOf({ spent: 1500, capReached: true })],
    ["credits off", creditsOf({ enabled: false })],
    ["out of credits", creditsOf({ reason: "out_of_credits" })],
  ] as const) {
    test(`runs no handoff with the 7d at 100% when the lookup reports ${what}`, { options: { usage_lookup: true } }, async ($, on) => {
      expect(await handoffRuns($, on, { rateLimits: [SEVEN_100], credits })).toEqual([]);
    });

    test(`runs no compaction with the 7d at 100% when the lookup reports ${what}`, { options: { usage_lookup: true, auto_compact: true } }, async ($, on) => {
      expect(await compactionRuns($, on, 190_000, [], [SEVEN_100], credits)).toEqual([]);
    });
  }

  console.log(`cockpit tests in random order, seed ${seed}`);
  // Every test gets this machine's timeout; a test's own options and body pass through.
  for (const [name, rest] of shuffled(queued)) {
    if (rest.length === 2) kitTest(name, { ...rest[0], timeoutMs }, rest[1]);
    else kitTest(name, { timeoutMs }, rest[0]);
  }
});
