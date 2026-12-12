// Much of this ports statusline.zsh, the shell status line it replaces: https://github.com/nerdalytics/claude-statusline
import type { Elements, EngineInterface, Register } from "claude-code";
import type { StatusCache, StatusCredits, StatusGit, StatusHits, StatusLimit, StatusPr, StatusSpend, StatusTokens, StatusUsage } from "../types";

type Ui = Elements["terminal"];

// A line or document read from a file or a command is unknown until narrowed; the types below name only the fields read.
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  speed?: unknown;
};
type TranscriptRow = { type?: string; subtype?: string; agentId?: string; timestamp?: string; requestId?: string; uuid?: string; message?: { model?: string; usage?: Usage } };
type GhCheck = { status?: string; state?: string; conclusion?: string; detailsUrl?: string; targetUrl?: string };
type GhPr = { number?: number; url?: string; state?: string; isDraft?: boolean; mergeable?: string; reviewDecision?: string | null; comments?: unknown[]; statusCheckRollup?: GhCheck[] | null };
type RGB = [number, number, number];
type Parts = ReturnType<Ui["Text"]>[];
type Snapshot = {
  usage: StatusUsage;
  model: string;
  tokens?: StatusTokens;
  turns?: number;
  // The subagents the turns tags count, finished ones included: the token scan's, or while the order pane shows and
  // merge_turns is off, made-up ones until one has run.
  turnAgents?: StatusTokens["agents"];
  compactAt?: number;
  sent?: number;
  git?: StatusGit;
  pr?: StatusPr | null;
  rejected?: Record<string, number>;
  // The subagents pending or running now, teammates left out, and their requests merged by time; unset while none is.
  agentHits?: { running: number; hits: StatusHits };
  // The latest usage lookup, and the billing day it and the profile gave.
  credits?: StatusCredits;
  billing?: number;
  // The amount spent that the session's first successful lookup reported.
  creditsBase?: { spent: number };
  // The order pane's made-up values stand in for the readings: the credits tag draws whatever the limits say.
  sampled?: true;
  // The 7d percent that 1% of the 5h costs, once this session measured it.
  k?: number;
  // The intervals a window read 100%, when the latest main-session reply with usage arrived and the 7d percent of the reading
  // that reply left: coverOf reads them.
  usedUp?: { from: number; to?: number }[];
  answeredAt?: number;
  answeredSent?: number;
  answeredSeven?: number;
  refusals?: Record<string, { at: number; overageStatus?: string; overageDisabledReason?: string }>;
  now: number;
  phase: number;
};
type Segment = (ui: Ui, s: Snapshot) => Parts;

const SEGMENTS = {
  model: ({ Box, Text }, s) => {
    const { from, to, bold } = modelStyle(s.model);
    return [run(Box, Text, formatModel(s.model), (i, n) => sweep(from, to, i, n, s.phase), bold)];
  },
  limit_7d: (ui, s) => limitSegment(ui, s, "7d"),
  // ponytail: probe, whether Claude Code reports a window beyond 7d and 5h (a Fable one?): drawn after the 5h bar as its
  // name and percentage. Give it a bar of its own, or delete this, once a screenshot says.
  limit_5h: (ui, s) => [
    ...limitSegment(ui, s, "5h"),
    ...limitsOf(s.usage.rateLimits, s.rejected, s.now * 1000)
      .filter((r) => !LIMITS.some((l) => l.kind === r.kind))
      .map((r) => ui.Text({ children: `${r.kind} ${r.percentUsed}%` })),
  ],
  credits: creditsSegment,
  context: ({ Box, Text }, s) => contextParts(Box, Text, s.usage.context, s.compactAt, smartZone),
  turns: ({ Box, Text }, s) => (s.turns !== undefined ? [turnParts(Box, Text, s.turns, s)] : []),
  // The subagents run and their requests, finished ones included, once one has run; merged, in the turns tag.
  agent_turns: ({ Box, Text }, s) => {
    const value = mergeTurns ? undefined : agentTurnsOf(s);
    return value ? [chipParts(Box, Text, { key: "agent_turns", mark: AGENT_MARK, value, ...stops("agent_turns") })] : [];
  },
  // The main conversation's costs, and its subagents' as a tag of their own; merged, both in the first.
  tokens: ({ Box, Text }, s) => (s.tokens ? tokenParts(Box, Text, s.tokens, mergeCosts).slice(0, 1) : []),
  agents: ({ Box, Text }, s) => (s.tokens ? tokenParts(Box, Text, s.tokens, mergeCosts).slice(1) : []),
  cache: ({ Box, Text }, s) => (s.tokens?.cache ? [cacheParts(Box, Text, s.tokens.cache, s.now, s.sent)] : []),
  // The main conversation's cache hits, and the running subagents' as a tag of their own; merged, every subagent's in the
  // first, the order pane's sample of the second left out too.
  cache_hits: ({ Box, Text }, s) => (s.tokens?.hits ? [hitsParts(Box, Text, s.tokens.hits, "cache_hits")] : []),
  agent_cache_hits: ({ Box, Text }, s) => (!mergeCacheHits && s.agentHits ? [hitsParts(Box, Text, s.agentHits.hits, "agent_cache_hits")] : []),
} satisfies Record<string, Segment>;

// What limitOf finds for one limit tag. `resetsAtMs` is its own reset; a paused tag holds the 7d's in `paused.until`.
// `cover` is set while credits cover a used-up window or work goes on past a used-up 7d. `endsAt` is the latest reset among the windows at 100%, in ms: the
// one that ends the block. `target` is the percent the limit is paced against. `bound` is set while the 7d bounds the 5h's
// target below 100%: the 7d's percent used and k, which the 5h's sentence reads the 7d's run-out and what it has left from.
type LimitReading = {
  limit: (typeof LIMITS)[number];
  found: StatusLimit;
  left?: number;
  pace?: { r: number; share: number; par: number };
  paused?: { until?: number };
  resetsAtMs?: number;
  cover?: Cover;
  refusal?: { said: string };
  endsAt?: number;
  target: number;
  bound?: { sevenUsed: number; k: number };
};

// A limit tag's window, its reading, the seconds until it resets (none without a reset time) and its pace, none until a
// reading has it. Every pace style's tag and the explanation read the pace here, the gauge and the words its r against
// the target, lanes and notch its par, so they agree. While the 7d is used up, a refusal still in force included, the 5h
// cannot be spent, unless a cover says it can: it is paused, with no pace, and `paused.until` holds the 7d's reset in ms (none without a reset time).
function limitOf(s: Snapshot, badge: (typeof LIMITS)[number]["badge"]): LimitReading | undefined {
  const limit = LIMITS.find((l) => l.badge === badge);
  const limits = limitsOf(s.usage.rateLimits, s.rejected, s.now * 1000);
  const found = limit && limits.find((r) => r.kind === limit.kind);
  if (!limit || !found) return undefined;
  const resetsAtMs = found.resetsAt ? Date.parse(found.resetsAt) : undefined;
  const left = resetsAtMs === undefined ? undefined : Math.floor(resetsAtMs / 1000) - s.now;
  const seven = limits.find((r) => r.kind === "seven_day");
  const cover = coverOf(s);
  const endsAt = Math.max(0, ...usedUpWindows(limits, undefined, s.now * 1000).flatMap((r) => (r.resetsAt && Date.parse(r.resetsAt) > s.now * 1000 ? [Date.parse(r.resetsAt)] : []))) || undefined;
  const target = badge === "5h" ? fiveHourTarget(found, seven, s.k, cover) : 100;
  if (badge === "5h" && seven && seven.percentUsed >= 100 && !cover) return { limit, found, left, paused: { until: seven.resetsAt ? Date.parse(seven.resetsAt) : undefined }, resetsAtMs, refusal: refusalOf(s, "seven_day"), endsAt, target };
  const bound = badge === "5h" && seven && s.k !== undefined && target < 100 ? { sevenUsed: seven.percentUsed, k: s.k } : undefined;
  return { limit, found, left, pace: paceOf(limit, found, s.now * 1000, target), resetsAtMs, cover, refusal: refusalOf(s, limit.kind), endsAt, target, bound };
}

// The 5h's target: what the 7d can still pay for at k 7d percent per 5h percent, up to its whole allowance. Its whole
// allowance until this session has measured k, when the 7d resets before this 5h window ends, refilling it first, and
// while work goes on past a used-up 7d, which then bounds nothing.
function fiveHourTarget(five: StatusLimit, seven: StatusLimit | undefined, k: number | undefined, cover: Cover | undefined): number {
  if (cover || k === undefined || !five.resetsAt || !seven?.resetsAt || Date.parse(seven.resetsAt) <= Date.parse(five.resetsAt)) return 100;
  return Math.min(100, five.percentUsed + (100 - seven.percentUsed) / k);
}

// How a used-up window is covered. "credits" when the latest lookup says they pay for it. "went-on" when work went on past a
// used-up 7d with no lookup to say so: a main-session request got a reply after the interval opened, that reply still read the
// 7d at 100%, and no refusal on the 7d is newer than the time that request was sent. A lookup that answered outranks that guess: credits off, the cap
// reached or the credits out leave it nothing. The 7d percent is the one the reply's own reading held, saved with its time:
// the current reading is overwritten by a poll every 2 s, and a refusal's made-up 100% is not a reply's.
type Cover = "credits" | "went-on";
function coverOf(s: Snapshot): Cover | undefined {
  if (usageLookup && s.credits) return creditsPay(s.credits) && windowUsedUp(s.usage.rateLimits, s.rejected, s.now * 1000) ? "credits" : undefined;
  const open = s.usedUp?.at(-1);
  // A reply in flight at a refusal was sent before it and says nothing of work going on past it, whenever it arrived.
  const refusedSince = (s.refusals?.seven_day?.at ?? 0) > (s.answeredSent ?? 0);
  return open && open.to === undefined && (s.answeredSeven ?? 0) >= 100 && s.answeredAt !== undefined && s.answeredAt > open.from && !refusedSince ? "went-on" : undefined;
}

// The refusal that explains a used-up window with no lookup result: the window's newest, still in force, whose rate-limit info
// said usage credits were rejected. A lookup that answered outranks it.
function refusalOf(s: Snapshot, kind: string): LimitReading["refusal"] {
  const refusal = s.refusals?.[kind];
  if ((usageLookup && s.credits) || refusal?.overageStatus !== "rejected" || (s.rejected?.[kind] ?? 0) <= s.now * 1000) return undefined;
  // Only org_level_disabled has wording; org_level_disabled_until and any other value print none.
  return { said: `usage credits were not available at the last refusal${refusal.overageDisabledReason === "org_level_disabled" ? " (your organization has them off)" : ""}` };
}

// Whether the lookup says usage credits pay for a window at 100%: extra usage enabled, the cap not reached, the credits not out.
const creditsPay = (credits: StatusCredits | undefined) => credits?.enabled === true && !credits.capReached && credits.reason !== "out_of_credits";

// One limit's tag, none until a reading has it: its badge, then its bar in the limit_style. The gauge's badge also reads
// the percent used, rounded as the run-out warning rounds it. Hovered, the explanation line shows the countdown.
function limitSegment({ Box, Text }: Ui, s: Snapshot, badge: (typeof LIMITS)[number]["badge"]): Parts {
  const reading = limitOf(s, badge);
  if (!reading) return [];
  const { limit, found, left, pace, paused } = reading;
  const timeLeft = left === undefined ? 0 : cells((left * 100) / limit.seconds, barCells[limit.badge]);
  // Paused, lanes and notch draw as a window used up with no time left, which leaves every cell empty; the gauge's
  // badge still reads the real percent used.
  const drawn = paused === undefined ? found : { ...found, percentUsed: 100 };
  const bar =
    limitStyle === "gauge"
      ? gaugeCells(Text, barCells[limit.badge], pace)
      : limitStyle === "lanes"
        ? lanesCells(Text, limit, drawn, paused === undefined ? timeLeft : 0, pace)
        : limitStyle === "notch"
          ? notchCells(Text, limit, drawn, pace)
          : classicCells(Text, limit, found, timeLeft);
  const label = limitStyle === "gauge" ? `${limit.badge} ${Math.round(found.percentUsed)}%` : limit.badge;
  const { to } = stops(`limit.${limit.badge}`);
  const children = [Text({ color: hex(contrast(to)), backgroundColor: hex(to), children: ` ${label} ` }), ...bar];
  return [Box({ key: limit.kind, flexDirection: "row", hover: { scope: explainScope(`limit_${limit.badge}`) }, children })];
}

// The lookup's credits while the tag draws: extra usage enabled and a limit window at 100%, the usage_lookup option on.
function creditsShown(s: Snapshot): StatusCredits | undefined {
  return s.sampled || (usageLookup && s.credits?.enabled && windowUsedUp(s.usage.rateLimits, s.rejected, s.now * 1000)) ? s.credits : undefined;
}

// The credits tag, none unless creditsShown: the currency's badge on credits.to, then the cap's share spent in the credits
// bar's length, drawn against the share of the billing month gone: that share counts while the month is known, and the
// pace only while creditsPace says there is one.
function creditsSegment({ Box, Text }: Ui, s: Snapshot): Parts {
  const credits = creditsShown(s);
  if (!credits) return [];
  const now = s.now * 1000;
  const seven = limitsOf(s.usage.rateLimits, s.rejected, now).find((r) => r.kind === "seven_day");
  const { paced, monthMs, gone } = creditsPace(credits, s, seven);
  // With a pace the month the lookup fell in; without one the month now, which a stale lookup may have left.
  const month = billingMonth(s.billing, seven, now);
  const monthPct = paced ? (gone * 100) / monthMs : month ? ((now - month.from) * 100) / (month.to - month.from) : undefined;
  const share = creditsShare(credits);
  const bar =
    limitStyle === "gauge"
      ? gaugeCells(Text, barCells.credits, paced && monthPct !== undefined ? { r: share / monthPct } : undefined)
      : limitStyle === "notch"
        ? creditsNotch(Text, credits, monthPct, paced)
        : creditsLanes(Text, credits, monthPct, paced);
  const label = limitStyle === "gauge" ? `${badgeOf(credits)} ${Math.round(share)}%` : badgeOf(credits);
  const { to } = stops("credits");
  const badge = Text({ color: hex(contrast(to)), backgroundColor: hex(to), children: ` ${label} ` });
  return [Box({ key: "credits", flexDirection: "row", hover: { scope: explainScope("credits") }, children: [badge, ...bar] })];
}

// Two lanes of ▀: the top one lit to the share of the cap spent, in the credits gradient by each cell's place in the
// whole bar, the bottom one to the share of the billing month gone, in pace.none, none of it with the month unknown.
// Both are rounded down to whole cells. Unlike a limit's lit cells the spent ones keep the gradient without a pace: grey
// over the grey month lane would show nothing. With a pace, the spent cells ahead of the month, counted from the
// unrounded shares and rounded up, at most all of them, are the top lane's last, amber turning red toward its end.
function creditsLanes(Text: Ui["Text"], credits: StatusCredits, monthPct: number | undefined, paced: boolean) {
  const n = barCells.credits;
  const spentPct = creditsShare(credits);
  const spentCells = creditsSpentCells(credits, n);
  const monthCells = monthPct === undefined ? 0 : cells(monthPct, n);
  const ahead = paced && monthPct !== undefined ? ((spentPct - monthPct) * n) / 100 : 0;
  const impacted = Math.min(spentCells, ahead > 0 ? wholeCellsAhead(ahead) : 0);
  const empty = color("empty");
  const { from, to } = stops("credits");
  return [...Array(n).keys()].map((i) => {
    const top = i >= spentCells ? empty : i < spentCells - impacted ? lerp(from, to, i, n) : overPace(i - (spentCells - impacted), impacted);
    return Text({ color: hex(top), backgroundColor: hex(i < monthCells ? color("pace.none") : empty), children: "▀" });
  });
}

// One lane of ▏-marked cells lit to the share of the cap spent, with a notch on the left edge of the cell after the cells
// of the month gone, both rounded down. Spent cells draw the credits gradient by their place in the whole bar: without a
// pace there is no notch and every one does; with one only those before the notch, those past it amber turning red away from it.
function creditsNotch(Text: Ui["Text"], credits: StatusCredits, monthPct: number | undefined, paced: boolean) {
  const n = barCells.credits;
  const spentCells = creditsSpentCells(credits, n);
  const notch = paced && monthPct !== undefined ? cells(monthPct, n) : undefined;
  const empty = color("empty");
  const mark = (rgb: RGB) => Text({ color: hex(color("pace.par")), backgroundColor: hex(rgb), children: "▏" });
  const { from, to } = stops("credits");
  // The notch stays inside the lane: a pace needs the lookup within its billing month, so less than all of it has gone.
  return [...Array(n).keys()].map((i) => {
    const fill = i >= spentCells ? empty : notch === undefined || i < notch ? lerp(from, to, i, n) : overPace(i - notch, spentCells - notch);
    return i === notch ? mark(fill) : Text({ color: hex(fill), backgroundColor: hex(fill), children: " " });
  });
}

// The cells the spend lights: its share rounded down, all of them once the cap is reached, though the spend read a
// little under it, as the lookup rounds it.
const creditsSpentCells = (credits: StatusCredits, n: number) => (credits.capReached ? n : cells(creditsShare(credits), n));

// The share of the cap spent, in percent; none of it with no cap.
const creditsShare = ({ spent, cap }: StatusCredits) => (cap > 0 ? (spent * 100) / cap : 0);

// The currencies with a symbol; any other shows its code.
const CURRENCY_SYMBOLS: Record<string, string> = { EUR: "€", USD: "$", GBP: "£" };

// The tag's badge: the currency's symbol, or its code where there is none.
const badgeOf = ({ currency }: StatusCredits) => CURRENCY_SYMBOLS[currency] ?? currency;

// An amount from the lookup, in minor units: `€10.11`, or `CHF 10.11` where the currency has no symbol.
function amountOf(minor: number, { decimals, currency }: StatusCredits): string {
  const symbol = CURRENCY_SYMBOLS[currency];
  return `${symbol ?? `${currency} `}${(minor / 10 ** decimals).toFixed(decimals)}`;
}

// The credits tag has no pace from a lookup older than this, or before this share of the billing month has passed.
const CREDITS_FRESH_MS = 600_000;
const CREDITS_PACE_FROM = 0.1;

// Whether the credits tag has a pace, and the billing month it is measured over: its length and the part gone when the spend
// was read (`credits.at`), in ms. The words and the drawing share it. The pace tells nothing once the month the lookup fell
// in has ended, and nothing once the cap is reached or the credits are out.
function creditsPace(credits: StatusCredits, s: Snapshot, seven: StatusLimit | undefined): { paced: boolean; monthMs: number; gone: number } {
  const now = s.now * 1000;
  const month = billingMonth(s.billing, seven, credits.at);
  const monthMs = month ? month.to - month.from : 0;
  const gone = month ? credits.at - month.from : 0;
  const paced = month !== undefined && month.to === billingMonth(s.billing, seven, now)?.to && limitStyle !== "classic" && !credits.capReached && credits.reason !== "out_of_credits" && credits.cap > 0 && now - credits.at <= CREDITS_FRESH_MS && gone >= CREDITS_PACE_FROM * monthMs;
  return { paced, monthMs, gone };
}

// A reset clock after the words that lead into it, or "" for a reset not ahead, which every tier leaves out alike.
const ledClock = (lead: string, clock: string | undefined) => (clock === undefined ? "" : `${lead} ${clock}`);

// A reset's clock, or none for a reset unknown or not ahead of `now`, the clock ledClock then leaves out.
const clockAhead = (resetMs: number | undefined, now: number) => (resetMs !== undefined && resetMs > now ? resetClock(resetMs, now) : undefined);

// The credits tag's explanation as its tiers, full first. The full tier: its badge and the share spent, rounded, then one
// sentence. With a pace it says when the cap runs out or what is left at the reset, from the share of the billing month
// gone when the spend was read (`credits.at`), the times counted from now. Without one it gives the amounts and the
// reset, when known.
function creditsWords(credits: StatusCredits, s: Snapshot): string[] {
  const now = s.now * 1000;
  const seven = limitsOf(s.usage.rateLimits, s.rejected, now).find((r) => r.kind === "seven_day");
  // The full and shorter tiers open with `head`, the short and values-only ones with `shortHead`.
  const head = `${badgeOf(credits)} at ${Math.round(creditsShare(credits))}%`;
  const shortHead = `${badgeOf(credits)} ${Math.round(creditsShare(credits))}%`;
  // Work resumes when the window that is used up resets: the later reset when both are, as limitWords names it.
  const resetOf = (r: StatusLimit) => (r.resetsAt ? Date.parse(r.resetsAt) : -Infinity);
  const ends = usedUpWindows(s.usage.rateLimits, s.rejected, now).reduce<StatusLimit | undefined>((a, r) => (a && resetOf(a) >= resetOf(r) ? a : r), undefined);
  if (credits.capReached && ends) {
    const badge = LIMITS.find((l) => l.kind === ends.kind)?.badge;
    const clock = clockAhead(resetOf(ends), now);
    return tiers(`${head}: the cap is reached, you can work again when the ${badge} resets${ledClock(" at", clock)}.`, `${head}: cap reached, work again when the ${badge} resets${ledClock(" at", clock)}.`, `${shortHead}: cap reached, ${badge} resets${ledClock("", clock)}`, `${shortHead} · cap${ledClock(" ·", clock)}`);
  }
  if (credits.reason === "out_of_credits") return tiers(`${head}: out of usage credits, buy more to keep going.`, `${head}: out of usage credits.`, `${shortHead}: out of credits`, `${shortHead} · out`);
  const [paid, cap] = [amountOf(credits.spent, credits), amountOf(credits.cap, credits)];
  const spent = `${paid} of ${cap} spent`;
  const resetsAt = billingMonth(s.billing, seven, now)?.to;
  if (resetsAt === undefined) return tiers(`${head}: ${spent}.`, `${head}: ${spent}.`, `${shortHead}: ${paid} of ${cap}`, `${paid}/${cap}`);
  const reset = dateClock(resetsAt, now);
  const { paced, monthMs, gone } = creditsPace(credits, s, seven);
  if (!paced) return tiers(`${head}: ${spent}, it resets on ${reset}.`, `${head}: ${spent}, resets ${reset}.`, `${shortHead}: ${paid} of ${cap}, resets ${reset}`, `${paid}/${cap} · ${reset}`);
  // Integers in ms until the last division, so a third of a 30-day month reads 10d0h, not 9d23h.
  const r = (credits.spent * monthMs) / (credits.cap * gone);
  if (Math.abs(r - 1) <= 0.05) return tiers(`${head}: at this pace it reaches the cap as it resets on ${reset}.`, `${head}: on pace to reach the cap on ${reset}.`, `${shortHead}: on pace, resets ${reset}`, `${shortHead} · on pace · ${reset}`);
  if (r < 1) {
    const left = amountOf(Math.round(credits.cap - (credits.spent * monthMs) / gone), credits);
    return tiers(`${head}: ${spent}, at this pace ${left} is left when it resets on ${reset}.`, `${head}: ${spent}, ${left} left when it resets on ${reset}.`, `${shortHead}: ${left} left at ${reset}`, `${shortHead} · ${left} left · ${reset}`);
  }
  const hitIn = ((credits.cap - credits.spent) * gone) / credits.spent - (now - credits.at);
  // A run-out under a minute away reads "any moment" with the whole time to the reset before it, as limitWords reads it;
  // one already passed (the lookup's reading is up to 10 minutes old) has no time to count, so it leaves the time out.
  const runsOut = hitIn >= 60_000 ? `in ${countdown(hitIn / 1000)}, ${countdown((resetsAt - now - hitIn) / 1000)}` : hitIn >= 0 ? `any moment, ${countdown((resetsAt - now) / 1000)}` : "any moment";
  // The short tier's words for the run-out, and the values-only tier's, which says a run-out any moment is due now.
  const shortRunsOut = hitIn >= 60_000 ? `out in ${countdown(hitIn / 1000)}` : "out any moment";
  const valuesRunsOut = hitIn >= 60_000 ? shortRunsOut : "out now";
  return tiers(`${head}: ${spent}, at this pace the cap runs out ${runsOut} before it resets on ${reset}.`, `${head}: ${spent}, the cap runs out ${runsOut} before it resets on ${reset}.`, `${shortHead}: cap ${shortRunsOut}, resets ${reset}`, `${shortHead} · ${valuesRunsOut} · ${reset}`);
}

// The billing month around `ms`: from the billing day at the 7d reading's local time of day, as nothing reports the cap's
// own, to the next one. A month shorter than the billing day ends on its last day. None without a billing day or a 7d reset time.
function billingMonth(billing: number | undefined, seven: StatusLimit | undefined, ms: number): { from: number; to: number } | undefined {
  const time = seven?.resetsAt ? new Date(seven.resetsAt) : undefined;
  if (billing === undefined || time === undefined || Number.isNaN(time.getTime())) return undefined;
  const today = new Date(ms);
  const boundary = (month: number) => new Date(today.getFullYear(), today.getMonth() + month, Math.min(billing, new Date(today.getFullYear(), today.getMonth() + month + 1, 0).getDate()), time.getHours(), time.getMinutes()).getTime();
  return boundary(0) <= ms ? { from: boundary(0), to: boundary(1) } : { from: boundary(-1), to: boundary(0) };
}

// The lines around the prompt, in the layout option: rows of tags, and a line of the mod's own for each offer and for
// the explanation line, which its /config toggle switches on. Lines before `prompt` draw above the prompt, the rest under it below the engine's
// hint line. A row holds any tags, the git ones and the status ones alike; the tags after a `hidden` line are off.
// /cockpit:order writes it by dragging. Applied in register.
// A spacer in a row takes a share of the room the tags leave, so what stands before it is pushed left and what stands
// after it right; spacers side by side take a share each. Among the lines a spacer is a blank line. A gap in a row is
// that many columns, fixed; tags with neither between them touch.
const SPACER = "spacer";
type Spacer = typeof SPACER;
const isSpacer = (name: string): name is Spacer => name === SPACER;
const GAPS = ["gap-1", "gap-2", "gap-3"] as const;
type Gap = (typeof GAPS)[number];
const isGap = (name: string): name is Gap => GAPS.some((gap) => gap === name);
type Filler = Spacer | Gap;
const isFiller = (name: string): name is Filler => isSpacer(name) || isGap(name);
const STATUS_ROW = ["model", "limit_7d", "limit_5h", "credits", "context", "turns", "agent_turns", "tokens", "agents", "cache", "cache_hits", "agent_cache_hits"] as const;
type StatusTag = (typeof STATUS_ROW)[number];
const GIT_ROW = ["folders", "branch", "worktree", "pr", "review", "comments", "sync", "conflict", "checks", "changes"] as const;
type GitTag = (typeof GIT_ROW)[number];
const TAGS = [...GIT_ROW, ...STATUS_ROW];
type Tag = GitTag | StatusTag;
const isTag = (name: string): name is Tag => TAGS.some((tag) => tag === name);
const isGitTag = (name: Tag): name is GitTag => GIT_ROW.some((tag) => tag === name);
// The hover group a status tag joins, which reveals its explanation in the explanation line, on either side of the prompt.
const explainScope = (tag: StatusTag) => `explain-${tag}`;
// The tags that need the pull request, which gh fetches.
const PR_TAGS: readonly Tag[] = ["pr", "review", "comments", "conflict", "checks"];
const LINES = ["fresh", "compact", "explain"] as const;
type Line = (typeof LINES)[number];
const isLine = (name: string): name is Line => LINES.some((line) => line === name);
const LINE_TOGGLES: Record<Line, string> = { fresh: "fresh_start", compact: "compact_hint", explain: "explain_row" };
type Row = (Tag | Filler)[];
const isRow = (line: unknown): line is Row => Array.isArray(line);
type Layout = { lines: (Row | Line | Spacer | "prompt")[]; hidden: Tag[] };
// Today's two rows: the git row above the prompt, the status row under it, each tag a column from the next.
const DEFAULT_LAYOUT = [GIT_ROW.join(",gap-1,"), "prompt", STATUS_ROW.join(",gap-1,"), ...LINES].join(";");
let layout: Layout = layoutOf(DEFAULT_LAYOUT);
let aboveLines: (Row | Line | Spacer)[] = [];
let belowLines: (Row | Line | Spacer)[] = [];
// Whether a row on either side of the prompt holds the tag, so it is switched on.
const isShown = (tag: Tag) => [...aboveLines, ...belowLines].some((line) => isRow(line) && line.includes(tag));

// The layout option: lines split by ";", tags and lines by ",". Unknown and repeated names are dropped; a tag left out
// goes after the one before it in the default order (the first one first in the first row), a prompt left out after the
// first row, an offer left out last. An empty option is the default.
function layoutOf(option: unknown): Layout {
  const text = typeof option === "string" && option.trim() !== "" ? option : DEFAULT_LAYOUT;
  const seen = new Set<string>();
  const once = (name: string) => !seen.has(name) && Boolean(seen.add(name));
  const lines: Layout["lines"] = [];
  const hidden: Tag[] = [];
  let off = false;
  for (const line of text.split(";")) {
    const names = line.split(",").map((name) => name.trim()).filter(Boolean);
    const [one] = names.length === 1 ? names : [];
    if (one === "hidden") off = true;
    else if (off) hidden.push(...names.filter((name): name is Tag => isTag(name) && once(name)));
    else if (one && isSpacer(one)) lines.push(one);
    else if (one && (one === "prompt" || isLine(one))) {
      if (once(one)) lines.push(one);
    } else lines.push(names.filter((name): name is Tag | Filler => isFiller(name) || (isTag(name) && once(name))));
  }
  const rows = lines.filter(isRow);
  TAGS.forEach((tag, i) => {
    if (seen.has(tag)) return;
    const before = TAGS[i - 1];
    const list: (Tag | Filler)[] = [...rows, hidden].find((l) => before !== undefined && l.includes(before)) ?? rows[0] ?? hidden;
    list.splice(before === undefined ? 0 : list.indexOf(before) + 1, 0, tag);
  });
  if (!seen.has("prompt")) lines.splice(rows[0] ? lines.indexOf(rows[0]) + 1 : 0, 0, "prompt");
  lines.push(...LINES.filter((line) => !seen.has(line)));
  return { lines, hidden };
}

// The layout as the option spells it, the hidden tags after a hidden line.
function layoutText({ lines, hidden }: Layout): string {
  return [...lines.map((line) => (isRow(line) ? line.join(",") : line)), ...(hidden.length > 0 ? ["hidden", hidden.join(",")] : [])].join(";");
}

// The /cockpit:order pane: the lines around a prompt marker, then every row's tags under its marker, each a list to
// drag. What stands after a list's "hidden" marker is switched off; the markers themselves do not drag. The lines keep a
// spacer and a new row after their hidden marker, to drag out, the tags a spacer and each gap: one dropped there is gone.
const ORDER_PANE = "cockpit-order";
const COLORS_PANE = "cockpit-colors";
const NEW_ROW = "row";
const LABELS: Record<string, string> = {
  model: "model",
  limit_7d: "7d limit",
  limit_5h: "5h limit",
  credits: "usage credits",
  context: "context",
  turns: "turns",
  agent_turns: "subagents' turns",
  tokens: "main session costs",
  agents: "subagent costs",
  cache: "cache",
  cache_hits: "cache hits",
  agent_cache_hits: "subagents' cache hits",
  folders: "folders",
  branch: "branch",
  worktree: "worktree",
  pr: "pull request",
  review: "review",
  comments: "comments",
  sync: "commits ahead and behind",
  conflict: "conflict",
  checks: "checks",
  changes: "changes",
  fresh: "cold cache: fresh start",
  compact: "smart zone: compaction",
  explain: "explanation line",
  prompt: "━━ your prompt ━━",
  hidden: "╌╌ hidden: switched off ╌╌",
  spacer: "↔ spacer",
  "gap-1": "␣ gap: 1 column",
  "gap-2": "␣ gap: 2 columns",
  "gap-3": "␣ gap: 3 columns",
  [NEW_ROW]: "▤ new row: drag it out, then drop tags under its marker",
};
type ListKey = "lines" | "tags";
const isList = (key: string): key is ListKey => key === "lines" || key === "tags";
type List = { items: string[]; labels: Record<string, string>; fixed: string[] };
// The merge_turns option: one turns chip counting the requests of the main conversation and every subagent of the session.
let mergeTurns = false;
// The merge_costs option: one cost chip for the main conversation and its subagents together.
let mergeCosts = false;
// The merge_cache_hits option: one cache_hits sparkline for the main conversation and every subagent of the session.
let mergeCacheHits = false;
let lists: Record<ListKey, List> = listsOf(layout, () => true);
// Changes whenever the lists do, so each list's Client drops a drag it kept from before. A random number, not a count:
// an option write loads the module again, and a count starting over at 0 could repeat a revision an older copy gave.
let rev = 0;
const listProps = (key: ListKey) => ({ ...lists[key], rev });

// The pane's two lists from a layout. The lines: each row as row-N, the prompt marker, the offers switched on and the
// spacers, then the hidden marker, the spacer and the new row to drag out, and the offers switched off. The tags: each
// row's marker and its tags, then the hidden marker, the spacer and gaps to drag out, and the hidden tags. With
// merge_costs on the costs are one tag, the total, and the subagents' tag is left out of the lists; a drop then leaves
// it out of the layout, which puts it back after the costs. merge_cache_hits makes the cache hits one tag the same way,
// and merge_turns the turns.
function listsOf(l: Layout, on: (line: Line) => boolean): Record<ListKey, List> {
  const listed = <T extends string>(names: T[]) => names.filter((name) => !(mergeCosts && name === "agents") && !(mergeCacheHits && name === "agent_cache_hits") && !(mergeTurns && name === "agent_turns"));
  const labels: Record<string, string> = { ...LABELS, turns: mergeTurns ? "total turns" : "turns", tokens: mergeCosts ? "total costs" : "main session costs", cache_hits: mergeCacheHits ? "total cache hits" : "cache hits" };
  const rows = l.lines.filter(isRow).map(listed);
  const id = (i: number) => `row-${i + 1}`;
  const named = (row: Row) => row.filter(isTag).map((tag) => labels[tag] ?? tag);
  const summary = (row: Row) => {
    const names = named(row);
    return names.length === 0 ? "empty" : names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
  };
  return {
    lines: {
      items: [...l.lines.flatMap((line) => (isRow(line) ? [id(l.lines.filter(isRow).indexOf(line))] : isLine(line) && !on(line) ? [] : [line])), "hidden", SPACER, NEW_ROW, ...LINES.filter((line) => !on(line))],
      labels: { ...labels, spacer: "↕ spacer: a blank line", ...Object.fromEntries(rows.map((row, i) => [id(i), `▤ row ${i + 1}: ${summary(row)}`])) },
      fixed: ["prompt", "hidden"],
    },
    tags: {
      items: [...rows.flatMap((row, i) => [id(i), ...row]), "hidden", SPACER, ...GAPS, ...listed(l.hidden)],
      labels: { ...labels, ...Object.fromEntries(rows.map((_, i) => [id(i), `━━ row ${i + 1} ━━`])) },
      fixed: [...rows.map((_, i) => id(i)), "hidden"],
    },
  };
}

// A list's names by zone: before the first marker, between the markers, after the last.
function zonesOf(list: string[], markers: string[]): string[][] {
  let zone: string[] = [];
  const zones = [zone];
  for (const name of list) {
    if (markers.includes(name)) {
      zone = [];
      zones.push(zone);
    } else {
      zone.push(name);
    }
  }
  return zones;
}

// What a drop in a list makes of the layout, and the offers' toggles. In the lines: the rows, offers and spacers above
// the hidden marker in their new order, the new row dragged out an empty row; a row dropped under it is gone and its
// tags hidden, an offer dropped there switched off and placed last. In the tags: each row the tags under its marker, those dragged above
// the first one into the first row; with no row to take them the drop is refused.
function dropped(key: ListKey, list: string[]): { layout: Layout; toggles: Record<string, boolean> } | undefined {
  const rows = layout.lines.filter(isRow);
  if (key === "lines") {
    const [shown = [], off = []] = zonesOf(list, ["hidden"]);
    const rowOf = (name: string) => rows[Number(/^row-(\d+)$/.exec(name)?.[1] ?? 0) - 1];
    const lines = shown.flatMap((name): Layout["lines"] => {
      const row = name === NEW_ROW ? [] : rowOf(name);
      return row ? [row] : name === "prompt" || isSpacer(name) || isLine(name) ? [name] : [];
    });
    const hidden = [...layout.hidden, ...off.flatMap((name) => rowOf(name)?.filter(isTag) ?? [])];
    // An offer switched off keeps a place, last, for when /config switches it on again.
    lines.push(...off.filter(isLine));
    return { layout: { lines, hidden }, toggles: Object.fromEntries(LINES.map((line) => [LINE_TOGGLES[line], shown.includes(line)])) };
  }
  const [lead = [], ...zones] = zonesOf(list, lists.tags.fixed);
  const hidden = zones.pop() ?? [];
  const [first, ...rest] = zones;
  if (!first) return lead.length > 0 ? undefined : { layout: { ...layout, hidden: hidden.filter(isTag) }, toggles: {} };
  const placed = [[...lead, ...first], ...rest].map((zone) => zone.filter((name): name is Tag | Filler => isTag(name) || isFiller(name)));
  let i = 0;
  return { layout: { lines: layout.lines.map((line) => (isRow(line) ? (placed[i++] ?? []) : line)), hidden: hidden.filter(isTag) }, toggles: {} };
}

const USAGE = { plugin: "cockpit", key: "usage" } as const;
const PACE_K = { plugin: "cockpit", key: "paceK" } as const;
const MODEL = { plugin: "cockpit", key: "model" } as const;
const TOKENS = { plugin: "cockpit", key: "tokens" } as const;
const TURNS = { plugin: "cockpit", key: "turns" } as const;
const COMPACT_AT = { plugin: "cockpit", key: "compactAt" } as const;
type Offer = "fresh" | "compact";
const DISMISSED = { plugin: "cockpit", key: "dismissed" } as const;
const SENT = { plugin: "cockpit", key: "sent" } as const;
const GIT = { plugin: "cockpit", key: "git" } as const;
const PR = { plugin: "cockpit", key: "pr" } as const;
const REJECTED = { plugin: "cockpit", key: "rejected" } as const;
const CREDITS = { plugin: "cockpit", key: "credits" } as const;
const BILLING = { plugin: "cockpit", key: "billing" } as const;
const CREDITS_BASE = { plugin: "cockpit", key: "creditsBase" } as const;
const LOOKUP_PACE = { plugin: "cockpit", key: "lookupPace" } as const;
const USED_UP = { plugin: "cockpit", key: "usedUp" } as const;
const SEEN_AT = { plugin: "cockpit", key: "seenAt" } as const;
const ANSWERED_AT = { plugin: "cockpit", key: "answeredAt" } as const;
const ANSWERED_SENT = { plugin: "cockpit", key: "answeredSent" } as const;
const ANSWERED_SEVEN = { plugin: "cockpit", key: "answeredSeven" } as const;
const REFUSALS = { plugin: "cockpit", key: "refusals" } as const;
const HANDOFF = { plugin: "cockpit", key: "handoff" } as const;
const TICK = { plugin: "cockpit", key: "tick" } as const;
const LOAD = { plugin: "cockpit", key: "load" } as const;
const STRETCH = { plugin: "cockpit", key: "stretch" } as const;
// Anthropic's pricing table as markdown, USD per million tokens.
const PRICING_URL = "https://platform.claude.com/docs/en/about-claude/pricing.md";
// The tick also paces the animations: $.ui.invalidate caps the band at thirty redraws a second.
const FRAME_MS = 100;
// What no event announces is polled: limits (other sessions spend them too) and git (edits and branch switches from
// anywhere). A scan is about 0.15 s of git work, so a poll runs one only when the checkout's or the repository's git
// files, the root or the current folder changed, and at least every GIT_SCAN_MS, for edits that touch no git file. The PR goes over the network,
// so on a branch change or once a minute, and every 10 s while its checks are running or queued.
const POLL_MS = 2_000;
const GIT_SCAN_MS = 30_000;
const PR_POLL_MS = 60_000;
const PR_BUSY_POLL_MS = 10_000;
// Other sessions' transcripts, for a limit one of them was refused on: a few hours of them read, so less often.
const REJECTED_POLL_MS = 10_000;
// Before the cache goes cold the mod runs the handoff skill the handoff_skill option names, the plugin's own by default,
// once per idle stretch, when the person's auto_handoff option (plugin.json userConfig, a /config row) is on: while the
// cache is warm the handoff reads it at the hit price, and the document it leaves lets the next session start without it.
const HANDOFF_COMMAND = "cockpit:handoff";
// A handoff stays the session's own until a main-conversation request comes later than its file by more than this: the
// reply that closes the handoff's turn lands a little after the file, and a later one means the work went on without it.
const HANDOFF_GRACE_MS = 5 * 60_000;
// With the keep_warm_pings option on, a minimal prompt of the mod's own reads the cache just before it expires, which
// restarts its TTL at the read price. The lead is how many seconds before expiry the ping goes out, by TTL; the gap
// keeps one ping from going out twice before its turn has started.
const PING_TEXT = "The prompt cache needs a request to stay warm. Reply with the single word ok and use no tools.";
const PING_LEAD_S: Record<number, number> = { 3_600: 300, 300: 60 };
// Claude Code compacts a long idle conversation about 54 minutes into an hour's cache unless idleCompaction is false in
// settings.json. A compaction before the handoff would leave the handoff a summary to summarise, so on an hour's cache
// the mod acts this many seconds before expiry, 50 minutes in, while that setting is not false.
const IDLE_COMPACT_LEAD_S = 600;
const PING_GAP_MS = 10_000;
// Sweep speed per effort, linear: each step adds a ninth of a cycle a second, so high (3) sweeps once every 3 s.
// "none" is a request sent without effort; a level missing here (a numeric budget) sweeps as high.
const HIGH_STEPS = 3;
const EFFORT_STEPS: Record<string, number> = { none: 0, low: 1, medium: 2, high: HIGH_STEPS, xhigh: 4, max: 5 };
const STEP_CYCLES_PER_SECOND = 1 / 9;

// A reset time counts as moved, a new window, only by this much: nothing shows that a window's resetsAt reads the same
// in every reading, and two real windows of one limit are at least 5 hours apart.
const RESET_MOVED_MS = 60_000;
// The share of the smart zone the context has used when the line offering a compaction appears.
const COMPACT_HINT_AT = 0.9;
const SMART_ZONE_URL = "https://www.aihero.dev/ai-coding-dictionary/smart-zone";
// How far into the dumb zone the context is, by its size over the smart zone's: the further, the sloppier the model.
// A log scale, each step half as far again as the last, so the words move on by a share of the context, not by a fixed
// count of tokens: on a 200K zone, just into up to 300K, well into up to 450K, deep into up to 675K.
const DUMB_ZONE_DEPTHS: [number, string][] = [[1.5, "just into"], [2.25, "well into"], [3.375, "deep into"]];
const LIMITS: { kind: string; badge: "7d" | "5h"; seconds: number }[] = [
  { kind: "seven_day", badge: "7d", seconds: 604_800 },
  { kind: "five_hour", badge: "5h", seconds: 18_000 },
];
// How both limit tags draw, the limit_style option.
const LIMIT_STYLES = ["classic", "lanes", "gauge", "notch"] as const;
type LimitStyle = (typeof LIMIT_STYLES)[number];
// The cells each bar draws when its length option is unset: 7d, 5h and context as cockpit 1.1.0 drew them.
const BAR_CELLS = { "7d": 7, "5h": 10, context: 10, credits: 5, cache_hits: 12, agent_cache_hits: 12, merged_cache_hits: 12 };
// Every colour the mod draws, by its name in the colors option: the /cockpit:colors pane's rows, under the group the
// first of them names, a gradient's ends as light and dark before their label. A gradient runs from its .from colour to
// its .to; with the gradients option off a run is its .from colour alone, and .to is not asked for. The colour code, by
// what a thing does:
// - hoverable: a tag, then the value on the grey (empty); hovered, its explanation shows on the grey in the explanation line;
// - data without a hover: a tag, then the value on no background, as every chip is with the explanation line off;
// - plain text: coloured or dim, on no background;
// - a button: icon and label on one fill, between two half-block bars, in a colour no chip uses;
// - a link: gradient text on no background, opened by a click.
const COLORS = {
  // The four stops of statusline.zsh's _sl_pal. A row's git parts each take a gradient one stop wide, starting at blue
  // and stepping on per part; the model's name a window one step wide that slides towards pink as the family gets stronger.
  "palette.1": { group: "Palette: the git parts in turn, and the model's name by family", label: "cyan: Haiku", rgb: [34, 211, 216] },
  "palette.2": { group: "", label: "blue: a row's first git part, Opus", rgb: [96, 165, 250] },
  "palette.3": { group: "", label: "purple: Fable and Mythos", rgb: [168, 85, 247] },
  "palette.4": { group: "", label: "pink", rgb: [217, 70, 239] },
  "limit.7d.from": { group: "7d limit bar and badge", label: "", rgb: [192, 132, 252] },
  "limit.7d.to": { group: "", label: "the badge", rgb: [100, 50, 150] },
  "limit.5h.from": { group: "5h limit bar and badge", label: "", rgb: [34, 211, 238] },
  "limit.5h.to": { group: "", label: "the badge", rgb: [15, 140, 150] },
  // A limit's pace, in every style but classic: amber to red for an allowance that runs out early; for one that goes
  // unused, slate in gauge and notch, and in lanes blue, as spending is welcome. Deep red marks a lanes overspend its
  // token lane is too short to show.
  "pace.under": { group: "Limit pace", label: "gauge and notch: under pace", rgb: [148, 163, 184] },
  "pace.over.from": { group: "", label: "over pace", rgb: [251, 191, 36] },
  "pace.over.to": { group: "", label: "over pace, much of the window left at run-out", rgb: [239, 68, 68] },
  "pace.spare": { group: "", label: "lanes: token cells spare under pace, where spending is welcome", rgb: [96, 165, 250] },
  "pace.severe": { group: "", label: "lanes: the time lane, when more cells are over pace than the token lane holds", rgb: [153, 27, 27] },
  "pace.par": { group: "", label: "the gauge's pipe and the notch", rgb: [229, 231, 235] },
  "pace.none": { group: "", label: "a limit drawn without a pace: the gauge's pipe, the lanes and the notch's usage", rgb: [107, 114, 128] },
  // The credits tag's spent cells, lighter to darker as the limits' are, and its badge on the darker. The costs chip's
  // stops, copied so that either can be changed alone.
  "credits.from": { group: "Usage credits bar and badge", label: "", rgb: [217, 70, 239] },
  "credits.to": { group: "", label: "the badge", rgb: [134, 25, 143] },
  // statusline.zsh's _sl_gyr_ramp: green to yellow at 50%, then to red. Three meanings, so with gradients off each stays,
  // as a band of its own.
  "context.low": { group: "Context bar and badge", label: "plenty left", rgb: [34, 197, 94] },
  "context.mid": { group: "", label: "half used", rgb: [250, 204, 21] },
  "context.high": { group: "", label: "nearly full", rgb: [239, 68, 68] },
  // statusline.zsh's overflow colour: its piecewise blend toward purple never ran, as nothing set the tokens it scaled.
  "context.over": { group: "", label: "past auto-compaction", rgb: [239, 68, 68] },
  // The chips' stops, lighter to darker, as the limits' are: the mark sits on the darker.
  "turns.from": { group: "Prompts chip", label: "", rgb: [96, 165, 250] },
  "turns.to": { group: "", label: "the mark", rgb: [37, 99, 235] },
  // The subagents' costs chip's stops, copied so that either can be changed alone.
  "agent_turns.from": { group: "Subagents' turns chip", label: "", rgb: [251, 191, 36] },
  "agent_turns.to": { group: "", label: "the mark", rgb: [180, 83, 9] },
  "costs.from": { group: "Costs chip", label: "", rgb: [217, 70, 239] },
  "costs.to": { group: "", label: "the mark", rgb: [134, 25, 143] },
  "agents.from": { group: "Subagents' costs chip", label: "", rgb: [251, 191, 36] },
  "agents.to": { group: "", label: "the mark", rgb: [180, 83, 9] },
  // The cache_hits sparkline: its sparks with the badge, and a bust with the bust count. A hits.low saved before the
  // sparks followed the drawn requests is no name here, so it colours nothing and the next save drops it.
  "hits.spark": { group: "Cache hits", label: "the sparks and the badge", rgb: [74, 222, 128] },
  "hits.bust": { group: "", label: "a bust and the bust count", rgb: [239, 68, 68] },
  // The agent_cache_hits sparkline's, apart so either tag can be recoloured alone: its sparks blue by default, its bust
  // colour the cache_hits default.
  "agent_hits.spark": { group: "Subagents' cache hits", label: "the sparks and the badge", rgb: [96, 165, 250] },
  "agent_hits.bust": { group: "", label: "a bust and the bust count", rgb: [239, 68, 68] },
  // The cache chip: green while the next prompt reads the cache, red once it writes it again.
  "cache.warm.from": { group: "Cache chip, warm", label: "", rgb: [74, 222, 128] },
  "cache.warm.to": { group: "", label: "the mark", rgb: [21, 128, 61] },
  "cache.cold.from": { group: "Cache chip, cold", label: "the fresh-start line's $", rgb: [248, 113, 113] },
  "cache.cold.to": { group: "", label: "the mark", rgb: [185, 28, 28] },
  notice: { group: "Warnings", label: "the compaction line's diamond and link, the run-out warning's sign", rgb: [251, 191, 36] },
  // A pull request's number, whole in one colour by state; a failed check's cross stands out from the row's gradient.
  "pr.open": { group: "Pull request", label: "open", rgb: [250, 204, 21] },
  "pr.draft": { group: "", label: "draft", rgb: [240, 240, 245] },
  "pr.merged": { group: "", label: "merged", rgb: [168, 85, 247] },
  "pr.closed": { group: "", label: "closed", rgb: [130, 135, 152] },
  "pr.failed": { group: "", label: "a failed check's cross", rgb: [239, 68, 68] },
  empty: { group: "Empty", label: "bar cells past their end, the grey behind a value that hovers and behind its explanation", rgb: [55, 58, 72] },
  // main: the action an offer makes; secondary: the cross that hides it.
  "button.main.fill": { group: "Buttons: Start fresh and Compact", label: "fill", rgb: [79, 70, 229] },
  "button.main.label": { group: "", label: "label", rgb: [199, 210, 254] },
  "button.secondary.fill": { group: "Buttons: the cross that hides an offer", label: "fill", rgb: [51, 65, 85] },
  "button.secondary.label": { group: "", label: "label", rgb: [203, 213, 225] },
} satisfies Record<string, { group: string; label: string; rgb: RGB }>;
type ColorName = keyof typeof COLORS;
// The names of the gradients: the colours with a .from.
type Gradient = ColorName extends infer N ? (N extends `${infer G}.from` ? G : never) : never;
const isColor = (name: string): name is ColorName => Object.hasOwn(COLORS, name);
// The colors option's overrides, by name, and the gradients option; set as the module registers.
let overrides = new Map<ColorName, RGB>();
let gradients = true;
// A colour as drawn: the person's, else the default; with gradients off a .to is its .from.
function color(name: ColorName): RGB {
  const from = gradients ? undefined : name.replace(/\.to$/, ".from");
  if (from !== undefined && from !== name && isColor(from)) return color(from);
  return overrides.get(name) ?? COLORS[name].rgb;
}
const stops = (name: Gradient) => ({ from: color(`${name}.from`), to: color(`${name}.to`) });
const PALETTE = ["palette.1", "palette.2", "palette.3", "palette.4"] as const;
// The stop at a position that wraps around the four.
const stop = (i: number): RGB => color(PALETTE[i % PALETTE.length] ?? PALETTE[0]);
type ButtonLook = { fill: RGB; label: RGB };
const buttonLook = (kind: "main" | "secondary"): ButtonLook => ({ fill: color(`button.${kind}.fill`), label: color(`button.${kind}.label`) });
type ModelStyle = { from: RGB; to: RGB; bold?: true };
// Mythos is Fable's model without Fable's safeguards: Fable's colours, bold. Without gradients a family is its first stop.
function modelStyles(): Record<string, ModelStyle> {
  const step = (from: RGB, to: RGB, bold?: true): ModelStyle => ({ from, to: gradients ? to : from, bold });
  return {
    haiku: step(stop(0), stop(1)),
    // Glyph 1 of 3 in a lerp is the halfway colour.
    sonnet: step(lerp(stop(0), stop(1), 1, 3), lerp(stop(1), stop(2), 1, 3)),
    opus: step(stop(1), stop(2)),
    fable: step(stop(2), stop(3)),
    mythos: step(stop(2), stop(3), true),
  };
}

// The colors option, a comma list of name=#rrggbb: an unknown name or a colour that does not read is left out.
// credits.spent, the credits tag's one colour before its gradient, is read as credits.from unless the list names
// credits.from itself, wherever it stands. saveColor rebuilds the option from this, so the next save drops the old name.
function overridesOf(option: unknown): Map<ColorName, RGB> {
  const found = new Map<ColorName, RGB>();
  let spent: RGB | undefined;
  for (const entry of typeof option === "string" ? option.split(",") : []) {
    const [name = "", value = ""] = entry.split("=").map((part) => part.trim());
    const rgb = rgbOf(value);
    if (name === "credits.spent" && rgb) spent = rgb;
    if (isColor(name) && rgb) found.set(name, rgb);
  }
  if (spent && !found.has("credits.from")) found.set("credits.from", spent);
  return found;
}

// Six hex digits, with a # or without, in either case.
function rgbOf(text: string): RGB | undefined {
  const m = /^#?([0-9a-f]{6})$/i.exec(text);
  if (!m?.[1]) return undefined;
  const n = parseInt(m[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
// GitHub's own icons (octicons) and Font Awesome's, from the Nerd Font: CommitMono draws ✓ and ✗ as √ and X, and has no
// ⚠, ✎ or ✉ (each checked in the font's cmap).
const OCT_CHECK = "\uf42e";
const OCT_X = "\uf467";
const OCT_DOT = "\uf444";
const WARN_MARK = "\uf071";
const DRAFT_MARK = "\uf040";
const COMMENT_MARK = "\uf0e0";
const REVIEW_MARKS: Record<string, string> = { APPROVED: ` ${OCT_CHECK}`, CHANGES_REQUESTED: ` ${OCT_X}`, REVIEW_REQUIRED: " ⋯" };
// The subagent mark and the prompts mark. ⚡ (U+26A1) is East Asian Wide, so terminals give it two cells while
// CommitMono draws it in one, leaving a gap; Nerd Font's bolt (nf-fa-bolt, U+F0E7) is one cell. ↵ (U+21B5) is not in
// CommitMono and came from a fallback font; ⏎ (U+23CE) is.
const AGENT_MARK = "\uf0e7";
const PROMPT_MARK = "⏎";
// The moon's phases, empty to full: the context icon's fill, and the cache chip's time left (empty once cold).
const MOON = [..."○◔◑◕●"];
// A sparkline's steps, lowest first.
const SPARKS = [..."▁▂▃▄▅▆▇█"];
// The two sparkline tags: each one's colours, and the mark the subagents' draws before its badge.
type HitsTag = "cache_hits" | "agent_cache_hits";
const HITS_TAGS: Record<HitsTag, { colors: "hits" | "agent_hits"; mark?: string }> = { cache_hits: { colors: "hits" }, agent_cache_hits: { colors: "agent_hits", mark: AGENT_MARK } };
// Merged, the cache_hits tag draws at the merged tag's length, its own and the subagents' left as they are.
const sizedAs = (tag: HitsTag) => (mergeCacheHits && tag === "cache_hits" ? "merged_cache_hits" : tag);

let tick: { cancel: () => void } | undefined;
// Advanced per frame rather than derived from the clock, so a speed change carries on from where the sweep is.
let phase = 0;
// The main loop's effort as its last model request carried it; unknown until the first request.
let effort: string | number | undefined;
// Fetched once per session; undefined until a fetch parses, so a failed one is retried at the next scan.
let prices: Record<string, Price> | undefined;
// Frames since the session started; a poll runs every POLL_MS of them, so the engine's clock paces it.
let frames = 0;
// A model request ended since the last token scan; the scan waits for the next poll, by when the transcript has it.
let tokensStale = false;
// The person's options, set as the module registers.
let autoHandoff = false;
let freshStart = false;
// The handoff_file option: the folder the fresh start's file is looked for in, "" for the project's root, and the test
// its name passes.
let handoffFile = handoffFileOf(undefined);
// The handoff_skill option: the skill the automatic handoff runs. A value that is not a skill name runs the default, and
// the session's start says so once per load: register has no $ to toast with.
let handoffSkill: string = HANDOFF_COMMAND;
let handoffSkillIgnored = false;
let compactHint = false;
let autoCompact = false;
// Whether Claude Code compacts an idle session: its idleCompaction setting, on unless set to false. Read at the session's start.
let idleCompaction = true;
// The most pings per idle stretch, the keep_warm_pings option; 0 sends none.
let keepWarm = 0;
// The pings sent in the stretch since the person's prompt at pingFor, and when the last went out.
let pings = 0;
let pingFor = 0;
let pingAt = -Infinity;
// The cells each bar draws, from the limit_7d_length, limit_5h_length, context_length and credits_length options, and
// the sparklines' from cache_hits_length, agent_cache_hits_length and merged_cache_hits_length.
let barCells = { ...BAR_CELLS };
// The limit_style option; a value it does not know reads as classic.
let limitStyle: LimitStyle = "classic";
// The smart zone's size in tokens, statusline.zsh's SMART_CONTEXT_LIMIT, from the smart_zone_tokens option; 0 with the
// smart_zone option off.
let smartZone = 200_000;
// A main-conversation turn is in flight (from its first request to its end), so no handoff starts inside one.
let busy = false;
// When the person last sent a prompt, and when the mod last started a handoff: one handoff per stretch between prompts.
let promptAt = 0;
let handoffAt = 0;
// When the mod last started a compaction: one per stretch between prompts too.
let compactedAt = 0;
// The file the automatic handoff wrote, deleted at the person's next prompt: the conversation then goes on past it. Its
// path is "" and its time 0 from the handoff's start until a listing finds the file; when it was written (ms) after.
let wrote: { path: string; at: number } | undefined;
// A reload starts the module over, so the values above are also kept in the session's state and read back at its start:
// without them a reload leaves no prompt of the person's behind it, and the handoff waits for one.
const remember = ($: EngineInterface) => void $.state.set(STRETCH, { promptAt, handoffAt, compactedAt, wrote });
// The main conversation is being compacted, by whoever started it; the offer to compact is not drawn meanwhile.
// Each sign of it is kept apart, so the spinner saying something else does not end a /compact still running.
let compacting = false;
const compactingBy = { command: false, spinner: false };
function setCompacting($: EngineInterface, by: keyof typeof compactingBy, value: boolean) {
  if (compactingBy[by] === value) return;
  compactingBy[by] = value;
  compacting = compactingBy.command || compactingBy.spinner;
  $.ui.invalidate("ui.render");
}
// How long a dismissed offer stays hidden, in ms; 0 for the rest of the session.
let dismissFor = 0;
// The branch the shown PR belongs to and when it was fetched.
let prFor: string | undefined;
let prAt = 0;
// Whether the shown PR had checks running or queued, which a push or a finished run changes within seconds.
let prBusy = false;
// The turn_rate option. The last main turn's output tokens, its length and when its end was heard, for the
// line that closes it; and the rate each such line got, by instance, so a redraw after a later turn keeps its own.
let turnRate = false;
// The limit_forecast option: the run-out warning in the explanation line, when a limit runs out before its reset at the
// pace so far.
let limitForecast = false;
// The explain_row option: the explanation line, where hovering a tag shows its explanation.
let explainRow = false;
// The usage_lookup option: the credits tag's calls to Anthropic's usage and profile endpoints, off unless the person allows them.
let usageLookup = false;
// The lookup pacing: one lookup a minute at most, a wait after a failed one that doubles with each failure in a row. The
// time before which none runs, by the engine's clock, and the failures in a row so far are the session's state, LOOKUP_PACE.
const LOOKUP_GAP_MS = 60_000;
const LOOKUP_WAIT_MAX_MS = 3_600_000;
let lastTurn: { tokens: number; durationMs: number; at: number } | undefined;
const turnRates = new Map<string, string>();

export const register: Register = (on, options) => {
  // The person's options, from /config; a change there loads the module again with the new ones.
  autoHandoff = options.auto_handoff === true;
  freshStart = options.fresh_start === true;
  handoffFile = handoffFileOf(options.handoff_file);
  const skill = typeof options.handoff_skill === "string" ? options.handoff_skill.trim() : HANDOFF_COMMAND;
  // The name goes into a slash command, so only skill or plugin:skill of these characters gets there.
  handoffSkillIgnored = !/^[A-Za-z0-9._-]+(:[A-Za-z0-9._-]+)?$/.test(skill);
  handoffSkill = handoffSkillIgnored ? HANDOFF_COMMAND : skill;
  compactHint = options.compact_hint === true;
  autoCompact = options.auto_compact === true;
  keepWarm = typeof options.keep_warm_pings === "number" ? Math.max(0, Math.floor(options.keep_warm_pings)) : 0;
  dismissFor = typeof options.dismiss_minutes === "number" ? Math.max(0, options.dismiss_minutes) * 60_000 : 0;
  turnRate = options.turn_rate === true;
  mergeTurns = options.merge_turns === true;
  mergeCosts = options.merge_costs === true;
  mergeCacheHits = options.merge_cache_hits === true;
  limitForecast = options.limit_forecast === true;
  explainRow = options.explain_row === true;
  usageLookup = options.usage_lookup === true;
  // Each line on its side of the prompt, an offer only while its toggle is on.
  layout = layoutOf(options.layout);
  const shown = (line: Line) => options[LINE_TOGGLES[line]] === true;
  aboveLines = [];
  belowLines = [];
  let side = aboveLines;
  for (const line of layout.lines) {
    if (line === "prompt") side = belowLines;
    else if (isRow(line) || !isLine(line) || shown(line)) side.push(line);
  }
  lists = listsOf(layout, shown);
  rev = Math.random();
  smartZone = options.smart_zone !== true ? 0 : typeof options.smart_zone_tokens === "number" ? options.smart_zone_tokens : 200_000;
  barCells = {
    "7d": lengthOf(options.limit_7d_length, BAR_CELLS["7d"]),
    "5h": lengthOf(options.limit_5h_length, BAR_CELLS["5h"]),
    context: lengthOf(options.context_length, BAR_CELLS.context),
    credits: lengthOf(options.credits_length, BAR_CELLS.credits),
    cache_hits: lengthOf(options.cache_hits_length, BAR_CELLS.cache_hits),
    agent_cache_hits: lengthOf(options.agent_cache_hits_length, BAR_CELLS.agent_cache_hits),
    merged_cache_hits: lengthOf(options.merged_cache_hits_length, BAR_CELLS.merged_cache_hits),
  };
  limitStyle = LIMIT_STYLES.find((style) => style === options.limit_style) ?? "classic";
  overrides = overridesOf(options.colors);
  gradients = options.gradients !== false;
  on("session.start", async ($, e, next) => {
    const result = await next(e);
    await startSession($);
    return result;
  });

  // A /clear fires no session.start, and the new session starts with empty state: without this the tick reads no
  // LOAD, takes it for a newer copy's and stops, and nothing is read again until the first response. Not on
  // classic.SessionStart: where an organization manages Claude Code, the built-in sec-default plugin sends classic.*
  // past the plugins a person installs. A failure here, after `next`, leaves the /clear's own result standing.
  on("command.run", { command: "clear" }, async ($, e, next) => {
    const result = await next(e);
    await startSession($);
    return result;
  });

  // The layout is one long text: shown in /config, it cut every row's label there short. /cockpit:order edits it,
  // and a hidden row still takes a /config key=value with its key.
  on("config.describe", ($, e, next) => (/^cockpit(@|$)/.test(e.provider.plugin) && e.key.endsWith(".layout") ? next({ ...e, isHidden: true }) : next(e)));

  on("command.run", { command: "cockpit:order" }, async ($) => {
    await $.ui.open({ id: ORDER_PANE, title: "Cockpit order" });
    return { text: "Cockpit order pane opened." };
  });

  on("ui.render", { component: "Pane", requestId: ORDER_PANE }, ($, e, next) => {
    if (e.surface !== "terminal") return next(e);
    const ui = $.ui.resolve(e);
    // As wide as the pane, so a label wraps inside it rather than past its edge.
    const list = (key: ListKey) => ui.Client({ key, module: "./order-list.ts", width: "100%", props: listProps(key) });
    const spacers = "Drag the spacer out of hidden to add one, and drop one under hidden to take it away.";
    const gaps = "A gap is that many columns, fixed: tags with neither a gap nor a spacer between them touch. Gaps drag out of hidden as the spacer does.";
    return pane(ui, "Cockpit order", "Press a row, drag it, release to drop it. Anything dropped under hidden is switched off.", [
      ...section(ui, "Lines around the prompt", `A line above the prompt marker draws above your prompt. A line below it draws under your prompt. A row draws the tags under its marker in the list below. Drag the new row out of hidden to reserve one, then drop tags under its marker. A row dropped under hidden is gone, and its tags are switched off. The cold cache and smart zone lines show only while they apply. The explanation line always takes a line, and shows the run-out warning when a limit runs out before its reset. A spacer is a blank line. ${spacers}`),
      list("lines"),
      ...section(ui, "Tags", `Each row draws the tags under its marker, left to right. A spacer takes a share of the room the tags leave, pushing what stands before it left and what stands after it right. One spacer first draws the row against the right edge. Spacers side by side take a share each, so they push harder. ${gaps} ${spacers}`),
      list("tags"),
    ]);
  });

  // Each drop writes the /config options it changed, switches first: one write per option, since a write loads the module
  // again. The layout is one option, so a tag moved between rows is one write. The list is the same names moved, a
  // spacer as many times as before, the markers in their order.
  on("ui.message", { requestId: ORDER_PANE }, async ($, e, next) => {
    const key = e.element;
    const data = e.data;
    if (!isList(key) || !Array.isArray(data) || !data.every((name) => typeof name === "string")) return next(e);
    const { items, fixed } = lists[key];
    const sameNames = [...data].sort().join(",") === [...items].sort().join(",");
    if (!sameNames || !fixed.every((name, i) => i === 0 || data.indexOf(fixed[i - 1] ?? "") < data.indexOf(name))) return next(e);
    const drop = dropped(key, data);
    if (!drop) return { props: { ...listProps(key), rev: Math.random() } };
    const saved: Record<string, string | boolean> = { ...drop.toggles, layout: layoutText(drop.layout) };
    const changed = Object.entries(saved).filter(([field, value]) => value !== options[field]);
    changed.sort(([, a], [, b]) => Number(typeof b === "boolean") - Number(typeof a === "boolean"));
    for (const [field, value] of changed) {
      const deny = await setOption($, field, value);
      if (deny) {
        $.ui.toast(`Cockpit order: ${deny}`);
        return { props: { ...listProps(key), rev: Math.random() } };
      }
    }
    // A drop in one list can change the other (a new row's marker), so the pane draws both again.
    const now = { ...options, ...saved };
    layout = drop.layout;
    lists = listsOf(layout, (line) => now[LINE_TOGGLES[line]] === true);
    rev = Math.random();
    $.ui.invalidate("ui.render");
    return { props: listProps(key) };
  });

  on("command.run", { command: "cockpit:colors" }, async ($) => {
    await $.ui.open({ id: COLORS_PANE, title: "Cockpit colours", focus: true });
    return { text: "Cockpit colours pane opened." };
  });

  // The /cockpit:colors pane: a swatch and a field per colour, under the group it colours, and a button that turns the
  // gradients off and on. Without gradients only a gradient's first colour is asked for; the other keeps what was saved.
  on("ui.render", { component: "Pane", requestId: COLORS_PANE }, ($, e, next) => {
    if (e.surface !== "terminal") return next(e);
    const ui = $.ui.resolve(e);
    const { Box, Text, Input } = ui;
    const fields = Object.entries(COLORS).flatMap(([name, { group, label, rgb }]) => {
      if (!isColor(name) || (!gradients && name.endsWith(".to"))) return [];
      const end = name.endsWith(".from") ? (gradients ? "light end" : "colour") : name.endsWith(".to") ? "dark end" : "";
      // In a narrow pane the label wraps under itself; the swatch and the field keep their width, so the colour stays whole.
      const field = Box({
        flexDirection: "row",
        columnGap: 1,
        children: [
          Box({ flexShrink: 0, children: [Text({ color: hex(color(name)), children: "██" })] }),
          Box({ flexGrow: 1, flexShrink: 1, children: [Text({ children: [end, label].filter(Boolean).join(", ") })] }),
          Box({ flexShrink: 0, children: [Input({ key: name, value: hex(color(name)), placeholder: hex(rgb), submitLabel: "save", onSubmit: (value) => saveColor($, options.colors, name, value) })] }),
        ],
      });
      return group ? [...section(ui, group), field] : [field];
    });
    const toggle = async () => {
      const deny = await setOption($, "gradients", !gradients);
      if (deny) $.ui.toast(`Cockpit colours: ${deny}`);
    };
    return pane(ui, "Cockpit colours", "Type a colour as six hex digits, #22d3d8, and press Enter to save it. An empty field goes back to the default.", [
      Box({ height: 1 }),
      sentence(ui, [
        Text({ dimColor: true, children: gradients ? "Gradients are on. " : "Gradients are off: one colour per gradient. " }),
        button(ui, "gradients", "main", "◑", gradients ? "Turn gradients off" : "Turn gradients on", toggle),
      ]),
      ...fields,
    ]);
  });

  on("turn.step", async function* ($, e, next) {
    const { value: before = 0 } = await $.state.get(SENT);
    const sentAt = await $.clock.now();
    if (!e.agentId) {
      busy = true;
      effort = e.effort ?? "none";
      // The main conversation's request goes out now: its cache lives a TTL from here.
      void $.state.set(SENT, sentAt);
    }
    const response = yield* next(e);
    // No response (a limit refused the request, or it failed): the cache was not touched.
    if (!e.agentId && !response.usage) void $.state.set(SENT, before);
    // When the reply arrived, when its request was sent, and the 7d percent of the reading it left. Limits written before this hook resumes are older
    // than it, so a reply that brought the 7d to 100% itself counts as coming after the interval it opened; whether a host
    // writes them before or after is unchecked.
    if (!e.agentId && response.usage) {
      await $.state.set(ANSWERED_AT, await $.clock.now());
      await $.state.set(ANSWERED_SENT, sentAt);
      await $.state.set(ANSWERED_SEVEN, (await $.state.get(USAGE)).value?.rateLimits.find((r) => r.kind === "seven_day")?.percentUsed ?? 0);
    }
    tokensStale = true;
    return response;
  });

  on("session.measure", async ($, e, next) => {
    await setUsage($, e);
    return next(e);
  });

  // The offer to compact leaves while a compaction runs and returns if it ends without one. Not on session.compact:
  // where an organization manages Claude Code, the built-in sec-default plugin sends it past the plugins a person
  // installs. A /compact, the person's or the mod's own button, settles its command.run once the compaction ends or is
  // cancelled, and the signal aborts when the interrupt cuts the dispatch. Claude Code's own auto and idle compaction
  // run no command; the main conversation's spinner says them, as a subagent's does not.
  on("command.run", { command: "compact" }, async ($, e, next) => {
    setCompacting($, "command", true);
    next.signal.addEventListener("abort", () => setCompacting($, "command", false), { once: true });
    try {
      return await next(e);
    } finally {
      setCompacting($, "command", false);
    }
  });
  // shortcut: matches Claude Code's own spinner text, which 2.1.310 draws in English whatever the language setting; if a
  // release translates or rewords it, auto and idle compaction show the offer again, and this needs the new text.
  on("ui.render", { component: "Spinner", requestId: "main" }, ($, e, next) => {
    setCompacting($, "spinner", e.props.message?.startsWith("Compacting conversation") === true);
    return next(e);
  });

  on("prompt.submit", async ($, e, next) => {
    if (e.origin.kind === "composer") {
      promptAt = await $.clock.now();
      remember($);
      // A slash command, /clear before starting from the file by hand say, does not go on with the conversation.
      if (wrote && !e.command) void dropHandoff($);
    }
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId) busy = false;
    // The handoff's turn has ended: its file is written by now, or none will be, and a later one is not the mod's.
    if (!e.agentId && wrote?.at === 0)
      void findHandoff($).then(() => {
        if (wrote?.at !== 0) return;
        wrote = undefined;
        remember($);
      });
    if (turnRate && !e.agentId && e.usage && e.durationMs > 0) {
      lastTurn = { tokens: e.usage.output_tokens, durationMs: e.durationMs, at: await $.clock.now() };
      // The closing line may have drawn before this event: draw it again, now its tokens are known.
      $.ui.invalidate("ui.render");
    }
    if (!e.agentId) {
      await refresh($);
      refreshCredits($);
    }
    // A subagent's turn ends too, so its tokens and its edits show while the main turn still runs.
    refreshTokens($);
    refreshGit($);
    return result;
  });

  // The line that closes a turn (✻ Cooked for 7s · done 11:22 PM) gets the tokens the turn generated per second in its
  // verb: ✻ Cooked at 52 tok/s for 7s · done 11:22 PM, in the units of the rest of the row. The engine draws the line
  // as a Box of width 100%, so nothing beside it sits against its text, and it builds the rest of it from the verb and
  // the duration alone: the verb is the one place the engine's own text takes ours. The line takes the last turn's count
  // once, and only a line of about that length drawn within seconds of the turn's end, so a redraw of an older line
  // never takes a later turn's.
  on("ui.render", { component: "TurnDuration" }, async ($, e, next) => {
    if (!turnRate) return next(e);
    let rate = turnRates.get(e.requestId);
    // Read before the test of lastTurn, which then runs without a wait, so two lines drawn at once cannot both take it.
    const now = rate === undefined && lastTurn ? await $.clock.now() : 0;
    if (rate === undefined && lastTurn && now - lastTurn.at < 5_000 && Math.abs(lastTurn.durationMs - e.props.durationMs) < 1_000) {
      rate = formatTokens(Math.floor((lastTurn.tokens * 1_000) / lastTurn.durationMs));
      turnRates.set(e.requestId, rate);
      lastTurn = undefined;
    }
    return rate === undefined ? next(e) : next({ ...e, props: { ...e.props, word: `${e.props.word} at ${rate} tok/s` } });
  });


  // Under the prompt the engine's hint line draws, then the lines placed below it, in line_order. Among them are the
  // mod's own, one for each offer that holds: a fresh start once the cache is cold, a compaction once the smart zone is
  // nearly spent; and the explanation line, with the run-out warning when a limit runs out before it resets and the
  // explanation of a hovered tag. A draft in the prompt keeps them, as a reminder not to keep going. The fresh start waits while Claude works; the compaction does
  // not, for the command queues and runs once the session is idle. The offers have a button that hides them, for the
  // rest of the session or the dismiss_minutes option.
  on("ui.render", { component: "PromptHint" }, async ($, e, next) => {
    if (e.surface !== "terminal") return next(e);
    const drawn = await next(e);
    const ui = $.ui.resolve(e);
    const rows = await drawLines($, ui, belowLines, e.props.isWorking, (e.viewport?.columns ?? FALLBACK_COLUMNS) - HINT_INSET);
    return rows.length === 0 ? drawn : ui.Box({ flexDirection: "column", children: [drawn, ...rows] });
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.surface !== "terminal" || e.props.hasSurvey) return next(e);
    const ui = $.ui.resolve(e);
    // The band's columns less the column of padding each side.
    const rows = await drawLines($, ui, aboveLines, e.props.isWorking, e.props.bodyColumns - 2);
    if (rows.length === 0) return next(e);
    return ui.Box({ flexDirection: "column", paddingX: 1, children: rows });
  });
};

// Writes one of the mod's /config options, never another plugin's of the same name; a write loads the module again. Why
// it was not written, when it was not.
async function setOption($: EngineInterface, field: string, value: string | boolean): Promise<string | undefined> {
  // An installed copy is named for its marketplace too (cockpit@cc-mods, settings.json's pluginConfigs key). The list
  // leaves the hidden layout row out, so the key is any row of the mod's, its field swapped for this one.
  const own = (await $.config.list()).find((row) => /^cockpit(@|$)/.test(row.provider.plugin))?.key;
  return own ? (await $.config.set({ key: `${own.slice(0, own.lastIndexOf("."))}.${field}`, value })).deny : `no /config row ${field}`;
}

// Saves a colour typed in the colours pane into the colors option, as name=#rrggbb; an empty field, or the default typed
// out, drops the name, so the default stands. A colour that does not read writes nothing.
async function saveColor($: EngineInterface, option: unknown, name: ColorName, text: string): Promise<void> {
  const typed = text.trim();
  const rgb = rgbOf(typed);
  if (typed && !rgb) {
    $.ui.toast(`Cockpit colours: ${typed} is not a colour. Type six hex digits, as #22d3d8.`);
    return;
  }
  const saved = overridesOf(option);
  if (rgb && hex(rgb) !== hex(COLORS[name].rgb)) saved.set(name, rgb);
  else saved.delete(name);
  const value = [...saved].map(([key, c]) => `${key}=${hex(c)}`).join(",");
  if (value === (typeof option === "string" ? option : "")) return;
  const deny = await setOption($, "colors", value);
  if (deny) $.ui.toast(`Cockpit colours: ${deny}`);
}

// The named lines, in order, each as the elements it draws now (none for an offer that does not hold); a spacer is a
// blank line, and blank lines that meet, around an offer that does not hold or an empty row, draw as one. The
// explanation line always draws, so the blank lines around it never meet. While the order pane shows, every blank line
// draws, each row every tag, and an offer that does not hold, a row with no tags yet, or a blank explanation line, a
// dim line naming it in its place: a made-up offer would carry buttons that act.
async function drawLines($: EngineInterface, ui: Ui, names: (Row | Line | Spacer)[], isWorking: boolean, columns: number) {
  // The panes not reading leaves the lines as they are.
  const ordering = (await $.ui.panes().catch(() => [])).some((pane) => pane.id === ORDER_PANE && pane.isShown);
  const drawn: ReturnType<Ui["Box"]>[] = [];
  let blank = false;
  for (const name of names) {
    if (name === SPACER && blank && !ordering) continue;
    const found =
      isRow(name) ? [await drawRow($, ui, name, ordering)]
      : name === SPACER ? [ui.Box({ height: 1 })]
      : name === "fresh" ? [isWorking ? undefined : await freshStartLine($, ui)]
      : name === "compact" ? [await compactLine($, ui)]
      : [await explainLine($, ui, ordering, columns)];
    const empty = isRow(name) ? (name.some(isTag) ? undefined : "empty row: drop tags under its marker") : name === SPACER ? undefined : `${LABELS[name]}: shows when it applies`;
    if (ordering && empty && !found.some((line) => line !== undefined)) found.push(namingLine(ui, empty));
    for (const line of found) {
      if (line === undefined) continue;
      drawn.push(line);
      blank = name === SPACER;
    }
  }
  return drawn;
}

// The dim line the order pane draws in place of a line with nothing to show. `cut` cuts it at the edge with `…`, for the
// explanation line, which a narrow pane must not wrap onto a second row; the offers' naming lines wrap.
function namingLine(ui: Ui, text: string, { cut = false } = {}) {
  return ui.Box({ children: [ui.Text({ dimColor: true, ...(cut ? { wrap: "truncate-end" as const } : {}), children: `╌╌ ${text} ╌╌` })] });
}

// A row from the state, none until the first usage reading.
async function drawRow($: EngineInterface, ui: Ui, row: Row, ordering: boolean): Promise<ReturnType<Ui["Box"]> | undefined> {
  const s = await snapshotOf($, ordering);
  if (!s) return undefined;
  // A git tag draws nothing until the first git scan.
  const gitTag = s.git && gitParts(ui, s.git, s.pr);
  return rowOf(ui, row.map((name) => (isFiller(name) ? name : isGitTag(name) ? (gitTag ? gitTag(name) : []) : SEGMENTS[name](ui, s))));
}

// What the rows and the explanation line draw, read once by each, so an explanation always agrees with its tag; none
// until the first usage reading. Read every frame (the tick), so it moves live. While the order pane shows, the samples.
async function snapshotOf($: EngineInterface, ordering: boolean): Promise<Snapshot | undefined> {
  await $.state.get(TICK);
  const { value: usage } = await $.state.get(USAGE);
  if (!usage) return undefined;
  const { value: model = "" } = await $.state.get(MODEL);
  const { value: kept } = await $.state.get(TOKENS);
  // Spends a copy of the module before the cost split kept have no `after`, until the next scan rewrites them: all plan use.
  // Merged, cache_hits draws every subagent's requests of the session beside the main conversation's, a finished one's
  // too, so its cells stay; still nothing before the main conversation's first request.
  const hits = mergeCacheHits && kept?.hits ? mergedHits([kept.hits, ...Object.values(kept.bySubagent ?? {})], barCells.merged_cache_hits) : kept?.hits;
  const tokens = kept && { ...kept, main: { ...kept.main, after: kept.main.after ?? 0 }, agents: { ...kept.agents, after: kept.agents.after ?? 0 }, hits };
  const { value: turns } = await $.state.get(TURNS);
  const { value: compactAt } = await $.state.get(COMPACT_AT);
  const { value: sent } = await $.state.get(SENT);
  const { value: git } = await $.state.get(GIT);
  const { value: pr } = await $.state.get(PR);
  const { value: rejected } = await $.state.get(REJECTED);
  const { value: credits } = await $.state.get(CREDITS);
  const { value: billing } = await $.state.get(BILLING);
  const { value: creditsBase } = await $.state.get(CREDITS_BASE);
  const { value: { k } = {} } = await $.state.get(PACE_K);
  const { value: usedUp } = await $.state.get(USED_UP);
  const { value: answeredAt } = await $.state.get(ANSWERED_AT);
  const { value: answeredSent } = await $.state.get(ANSWERED_SENT);
  const { value: answeredSeven } = await $.state.get(ANSWERED_SEVEN);
  const { value: refusals } = await $.state.get(REFUSALS);
  // Read as the snapshot is built, so a finished subagent's requests leave the tag the frame it leaves the list.
  const working = (await agentsWorking($)).filter((a) => a.teammateId === undefined);
  const agentHits = working.length > 0 ? { running: working.length, hits: mergedHits(working.map((a) => tokens?.bySubagent?.[a.id]), barCells.agent_cache_hits) } : undefined;
  const live: Snapshot = { usage, model, tokens, agentHits, turns, turnAgents: tokens?.agents, compactAt, sent, git, pr, rejected, credits, billing, creditsBase, k, usedUp, answeredAt, answeredSent, answeredSeven, refusals, now: Math.floor((await $.clock.now()) / 1000), phase };
  return ordering ? withSamples(live) : live;
}

// While the order pane shows, a tag with nothing to show draws made-up values, so each one can be placed before it
// turns up during work: the limits, context, turns, the subagents' turns, costs, cache and both tags' cache hits; a
// branch, worktree, commits ahead and behind, conflict and changes; a pull request with its review, comments and checks.
// The limits' resets are set from now, so they show a pace.
function withSamples(s: Snapshot): Snapshot {
  const kinds = s.usage.rateLimits.map((r) => r.kind);
  const limit = (kind: string, percentUsed: number, seconds: number) => ({ kind, percentUsed, resetsAt: new Date((s.now + seconds) * 1000).toISOString() });
  const rateLimits = [...s.usage.rateLimits, ...[limit("seven_day", 40, 259_200), limit("five_hour", 20, 9_000)].filter((r) => !kinds.includes(r.kind))];
  const spend = (tokens: number, usd: number, requests: number) => ({ tokens, usd, requests, unpriced: 0, after: 0 });
  const sampleAgents = { ...spend(300_000, 0.9, 8), count: 2 };
  // Unmerged, the subagents' tag shows made-up costs too until a subagent has run.
  const tokens = s.tokens ? { ...s.tokens, agents: s.tokens.agents.count > 0 || mergeCosts ? s.tokens.agents : sampleAgents } : { main: spend(1_200_000, 4.2, 30), agents: sampleAgents };
  const g = s.git;
  const moved = g && (g.ahead > 0 || g.behind > 0);
  const edited = g && (g.added > 0 || g.deleted > 0 || g.changed > 0);
  const pr: StatusPr = s.pr ?? { number: 42, url: "", failedUrls: [], state: "open", conflicting: false, review: "", comments: 0, checks: { pending: 0, failure: 0, success: 0 } };
  const checked = pr.checks.pending + pr.checks.failure + pr.checks.success > 0;
  return {
    ...s,
    sampled: true,
    credits: s.credits?.enabled ? s.credits : { at: s.now * 1000, enabled: true, spent: 1011, cap: 1500, decimals: 2, currency: "EUR", capReached: false, reason: null },
    usage: { context: { ...s.usage.context, tokens: s.usage.context.tokens ?? Math.round(s.usage.context.window * 0.3) }, rateLimits },
    turns: s.turns ?? 6,
    // Merged, the made-up subagents stay out, so the turns tag counts the session's own requests.
    turnAgents: s.turnAgents?.count || mergeTurns ? s.turnAgents : sampleAgents,
    tokens: { ...tokens, cache: tokens.cache ?? { at: s.now * 1000, ttl: 3_600, read: 0.12, write: 1.5, prompt: 80_000, base: 20_000 }, hits: tokens.hits ?? sampleHits(s.now * 1000, barCells[sizedAs("cache_hits")], mergeCacheHits) },
    // Two made-up subagents while none runs, so the tag can be placed before one does.
    agentHits: s.agentHits ?? { running: 2, hits: sampleHits(s.now * 1000, barCells.agent_cache_hits) },
    git: g && {
      ...g,
      branch: g.branch || "feature",
      worktree: g.worktree || "spike",
      conflict: true,
      ...(moved ? {} : { ahead: 2, behind: 1 }),
      ...(edited ? {} : { added: 12, deleted: 3, changed: 2 }),
    },
    pr: {
      ...pr,
      review: pr.review || "APPROVED",
      comments: pr.comments || 3,
      ...(checked ? {} : { failedUrls: [""], checks: { pending: 1, failure: 1, success: 4 } }),
    },
  };
}

// The requests given, by time, the newest `cells`, and the busts of them all; a cost only while every one's busts are
// priced.
function mergedHits(each: (StatusHits | undefined)[], cells: number): StatusHits {
  const some = each.filter((h) => h !== undefined);
  return {
    points: some
      .flatMap((h) => h.points)
      .sort((a, b) => a.at - b.at)
      .slice(-cells),
    busts: {
      count: some.reduce((sum, h) => sum + h.busts.count, 0),
      at: some.reduce<number | undefined>((latest, h) => (h.busts.at === undefined || (latest !== undefined && latest >= h.busts.at) ? latest : h.busts.at), undefined),
      usd: pricedSum(some.map((h) => h.busts.usd)),
    },
  };
}

// The order pane's sparklines: every one of `n` cells a request, a minute apart, mostly near-perfect, with one far below
// them, the lowest spark, and one counted bust. With `mixed`, every other request is a subagent's, for the merged tag: each of those
// draws a spark, so both tags' spark colours show.
function sampleHits(now: number, n: number, mixed = false): StatusHits {
  const rates = [99.8, 99.5, 97.2, 100, 94, 99.9, 11.4, 99.1, 99.7, 98.6, 100, 99.4];
  return { points: Array.from({ length: n }, (_, i) => ({ at: now - (n - i) * 60_000, rate: rates[i % rates.length] ?? 100, ...(mixed && i % 2 === 1 ? { agent: true as const } : {}) })), busts: { count: 1, at: now - 6 * 60_000, usd: 0.7 } };
}

// A row of tags, each a list of parts, with spacers and gaps; nothing when no tag has a part. A run of spacers is one
// Box that grows by as many shares as it has spacers, down to no column. A gap is padding on the right of what stands
// before it, or a Box of its own at the row's start, so a wrapped line starts flush. A tag's parts stand a column
// apart; tags with neither between them touch. The gaps after the last tag are dropped: they part nothing, and would
// wrap a tag that fits.
// A tag with nothing to show folds with the gaps around it: between two drawn tags the widest of the gaps it split
// stays, so one column of each side's gap-1 is one column; against a spacer or the row's edge none stays.
// Too narrow for a row, it wraps between parts, as statusline.zsh's wrap_at did, rather than squeeze their glyphs.
// ponytail: no shrink steps; a single part wider than the line still gets squeezed.
function rowOf(ui: Ui, tags: (Parts | Filler)[]) {
  const items: { part?: Parts[number]; shares: number; pad: number }[] = [];
  let lead = 0;
  // The gap columns since the last tag or spacer drawn, split where a tag with nothing to show stood.
  let runs = [0];
  const place = (next: "tag" | "spacer") => {
    const last = items.at(-1);
    const columns = runs.length === 1 ? runs[0] ?? 0 : last?.part && next === "tag" ? Math.max(...runs) : 0;
    if (last) last.pad += columns;
    else lead += columns;
    runs = [0];
  };
  for (const tag of tags) {
    if (typeof tag === "string") {
      if (isSpacer(tag)) {
        place("spacer");
        const last = items.at(-1);
        if (last && !last.part) last.shares++;
        else items.push({ shares: 1, pad: 0 });
      } else {
        runs[runs.length - 1] = (runs.at(-1) ?? 0) + GAPS.indexOf(tag) + 1;
      }
    } else if (tag.length > 0) {
      place("tag");
      tag.forEach((part, i) => items.push({ part, shares: 0, pad: i < tag.length - 1 ? 1 : 0 }));
    } else {
      runs.push(0);
    }
  }
  if (!items.some((item) => item.part)) return undefined;
  const children = items.map(({ part, shares, pad }) =>
    part ? ui.Box({ flexShrink: 0, paddingRight: pad, children: [part] }) : ui.Box({ flexGrow: shares, paddingRight: pad }),
  );
  if (lead > 0) children.unshift(ui.Box({ flexShrink: 0, width: lead }));
  return ui.Box({ flexDirection: "row", flexWrap: "wrap", columnGap: 0, children });
}

function poll($: EngineInterface): void {
  void maybeKeepWarm($);
  void maybeHandoff($);
  void maybeCompact($);
  void $.session.usage().then((u) => setUsage($, u));
  serial("handoff", () => findHandoff($));
  void pollGit($);
  if (tokensStale) {
    tokensStale = false;
    refreshTokens($);
  }
}

// The seconds the warm cache has left, and the lead before expiry at which the mod acts on it; undefined when none is warm.
async function cacheClock($: EngineInterface): Promise<{ ttl: number; left: number; lead: number } | undefined> {
  const { value: tokens } = await $.state.get(TOKENS);
  const cache = tokens?.cache;
  if (!cache) return undefined;
  const { value: sent } = await $.state.get(SENT);
  const left = cacheLeft(cache, sent, Math.floor((await $.clock.now()) / 1000));
  const lead = cache.ttl === 3_600 && idleCompaction ? IDLE_COMPACT_LEAD_S : (PING_LEAD_S[cache.ttl] ?? 300);
  return left > 0 ? { ttl: cache.ttl, left, lead } : undefined;
}

// With keep_warm_pings on, sends a minimal prompt of the mod's own just before the cache expires, up to that many
// between two of the person's prompts; the handoff follows the last. The pings are the mod's own prompts, so they do
// not start a new stretch. None before the person's first prompt, as with the handoff; a usage limit nearly reached, a
// subagent at work or a turn running leaves them out.
async function maybeKeepWarm($: EngineInterface): Promise<void> {
  if (keepWarm <= 0 || promptAt === 0 || busy || (await agentsAtWork($)) || (await limitsNear($))) return;
  if (pingFor !== promptAt) {
    pingFor = promptAt;
    pings = 0;
  }
  if (pings >= keepWarm) return;
  const cache = await cacheClock($);
  if (!cache || cache.left > cache.lead) return;
  const now = await $.clock.now();
  if (now - pingAt < PING_GAP_MS) return;
  pingAt = now;
  pings++;
  try {
    await $.prompt.submit({ text: PING_TEXT });
  } catch (err) {
    // No more pings this stretch: the handoff, which has a try of its own, goes next.
    pings = keepWarm;
    $.ui.toast(`cockpit: the ping that keeps the cache warm did not start: ${err instanceof Error ? err.message : err}`);
  }
}

// Runs the handoff skill when the session is idle, the cache still warm and within its lead of going cold. Only on an
// hour's TTL: a five-minute cache goes cold at every short pause, and rewriting it costs little. With keep_warm_pings
// on it runs on either TTL, after the last ping. The handoff's own request refreshes the cache, so it waits for the
// person's next prompt before it may run again. While that window is open, a gate that holds is written to the
// handoff trace, the one place to see why no handoff followed.
async function maybeHandoff($: EngineInterface): Promise<void> {
  if (!autoHandoff) return;
  const cache = await cacheClock($);
  if (!cache || cache.left > cache.lead || (cache.ttl !== 3_600 && keepWarm <= 0)) return;
  const now = await $.clock.now();
  const no = (why: string) => traceHandoff($, now, `cache window open, no handoff: ${why}`);
  if (busy) return no("a turn is running");
  if (promptAt === 0) return no("no prompt of yours in this session");
  if (handoffAt >= promptAt) return no("a handoff already ran since your last prompt");
  const working = await agentsWorking($);
  if (working.length > 0) return no(`a subagent is at work: ${working.map((a) => `${a.type} ${a.status}`).join(", ")}`);
  if (await limitsNear($)) return no("a usage limit is nearly reached");
  // With pings on, the handoff waits for the last of them.
  if (keepWarm > 0 && (pingFor !== promptAt || pings < keepWarm || (await $.clock.now()) - pingAt < PING_GAP_MS)) return no("the keep-warm pings are not done");
  handoffAt = await $.clock.now();
  wrote = { path: "", at: 0 };
  remember($);
  traceHandoff($, handoffAt, `${Math.round(cache.left)} s of cache left, ${handoffSkill} started`);
  try {
    // The plugin's own skill writes its Written by line by its instructions; an argument would read as the next session's
    // focus there. Any other skill's argument asks the document to say which skill wrote it, which only a model that
    // follows it heeds.
    await $.command.run(handoffSkill === HANDOFF_COMMAND ? { command: handoffSkill } : { command: handoffSkill, args: `Note in the document that ${handoffSkill} wrote it.` });
  } catch (err) {
    wrote = undefined;
    remember($);
    $.ui.toast(`cockpit: the handoff before the cache goes cold did not start: ${err instanceof Error ? err.message : err}`);
  }
}

// Runs /compact when the session is idle and the context has used COMPACT_HINT_AT of the smart zone, the point where
// the line offering it appears. Its own request counts, so it waits for the person's next prompt before it may run again.
async function maybeCompact($: EngineInterface): Promise<void> {
  if (!autoCompact || smartZone <= 0 || busy || compactedAt >= promptAt || (await agentsAtWork($))) return;
  const { value: usage } = await $.state.get(USAGE);
  if (usage?.context.tokens === undefined || usage.context.tokens < smartZone * COMPACT_HINT_AT || (await limitsNear($))) return;
  compactedAt = await $.clock.now();
  remember($);
  await compactSession($);
}

// A limit reached refuses the request of a handoff or a compaction, and one nearly reached is better left to the
// person's own prompts: Fable and Mythos stop at 90% of the 5h window, the others at 98%. A window at 100% that usage
// credits cover refuses nothing, so it holds nothing.
async function limitsNear($: EngineInterface): Promise<boolean> {
  const { value: usage } = await $.state.get(USAGE);
  const { value: rejected } = await $.state.get(REJECTED);
  const { value: model = "" } = await $.state.get(MODEL);
  const { value: credits } = await $.state.get(CREDITS);
  const cap = /fable|mythos/i.test(model) ? 90 : 98;
  const covered = usageLookup && creditsPay(credits);
  return limitsOf(usage?.rateLimits ?? [], rejected, await $.clock.now()).some((r) => (r.percentUsed >= 100 ? !covered : r.kind === "five_hour" && r.percentUsed >= cap));
}

// A subagent still at work keeps the session alive: its answer comes back to the main conversation, which writes the
// cache again then anyway, and /clear would cut it off. So no handoff and no fresh start while one runs. Only a loop
// that has started or is about to counts: a `waiting` one is held on background work it owns, which is listed on its
// own, or on a plan's approval, which may never come, and would hold the handoff all night.
async function agentsAtWork($: EngineInterface): Promise<boolean> {
  return (await agentsWorking($)).length > 0;
}

async function agentsWorking($: EngineInterface) {
  return (await $.agent.list()).filter((a) => a.status === "pending" || a.status === "running");
}

// Limits are the account's, but a session hears its figures only in its own responses: a window another session was
// refused on shows used up here too, until it resets.
function limitsOf(limits: StatusLimit[], rejected: Record<string, number> | undefined, nowMs: number): StatusLimit[] {
  const byKind = new Map(limits.map((l) => [l.kind, l]));
  for (const [kind, at] of Object.entries(rejected ?? {})) {
    if (at > nowMs) byKind.set(kind, { kind, percentUsed: 100, resetsAt: new Date(at).toISOString() });
  }
  return [...byKind.values()];
}

// The refusals are in the sessions' transcripts, each with the window it hit and when that resets. A refused session
// adds little after its refusal, so only each transcript's last 256 KB is read: 0.1 s of CPU, where all of them took 1.3 s.
// ponytail: transcripts written in the last 5 h only; a 7d refusal older than that shows once a response reports it.
function refreshRejected($: EngineInterface): void {
  serial("rejected", async () => {
    const tails = `find "$1" -name '*.jsonl' -mmin -300 -exec sh -c 'for f; do tail -c 262144 "$f"; echo; done' sh {} + | grep -F '"apiError":"usage_limit_reached"'`;
    const { stdout } = await $.process.run(["sh", "-c", tails, "sh", `${await configDir($)}/projects`], { timeoutMs: 10_000 });
    const rejected: Record<string, number> = {};
    const refusals: Record<string, { at: number; overageStatus?: string; overageDisabledReason?: string }> = {};
    for (const line of stdout.split("\n")) {
      const row = parseJson(line);
      const hit = isRecord(row) && row.apiError === "usage_limit_reached" ? (row.quotaLimits ?? (isRecord(row.apiErrorParams) ? row.apiErrorParams.rate_limit_info : undefined)) : undefined;
      if (!isRecord(hit) || typeof hit.rateLimitType !== "string" || typeof hit.resetsAt !== "number") continue;
      // shortcut: seven_day_overage_included is taken for the 7d by its name and one day's refusals, on a seat whose
      // organization has usage credits off; give it a kind of its own once a refusal shows it resets apart from the 7d.
      const kind = hit.rateLimitType === "seven_day_overage_included" ? "seven_day" : hit.rateLimitType;
      rejected[kind] = Math.max(rejected[kind] ?? 0, hit.resetsAt * 1000);
      // A row without a readable time says nothing of when the refusal came.
      const at = Date.parse(isRecord(row) && typeof row.timestamp === "string" ? row.timestamp : "");
      if (Number.isNaN(at) || at <= (refusals[kind]?.at ?? 0)) continue;
      refusals[kind] = {
        at,
        ...(typeof hit.overageStatus === "string" ? { overageStatus: hit.overageStatus } : {}),
        ...(typeof hit.overageDisabledReason === "string" ? { overageDisabledReason: hit.overageDisabledReason } : {}),
      };
    }
    await $.state.set(REJECTED, rejected);
    await $.state.set(REFUSALS, refusals);
  });
}

// The newest handoff file in the handoff_file folder written since this session started (a /clear starts another). The
// root is read each time, since each session has its own.
async function findHandoff($: EngineInterface): Promise<void> {
  const [root, { startedAt }] = await Promise.all([$.session.root(), $.session.usage()]);
  const { folder, test } = handoffFile;
  const dir = folder === "" ? root : folder.startsWith("/") ? folder : `${root}/${folder}`;
  // A folder that is missing, or that a hook keeps the mod from listing, offers nothing and says nothing: left to
  // serial, the failure would keep the last offer standing.
  // A control character or line separator in a name would break the prompt Start fresh sends, which names the file.
  const newest = (await $.fs.list(dir).catch(() => []))
    .filter((f) => f.kind === "file" && test.test(f.name) && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(f.name) && f.mtimeMs >= startedAt)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  const found = newest && { path: `${dir.replace(/\/$/, "")}/${newest.name}`, bytes: newest.size, at: newest.mtimeMs };
  // shortcut: the first file written since the automatic handoff started is taken for its own; another session's handoff
  // in the same folder within that turn would be taken instead. Name the file from the mod if that ever happens.
  if (found && wrote?.at === 0 && found.at >= handoffAt) {
    wrote = { path: found.path, at: found.at };
    remember($);
  }
  await $.state.set(HANDOFF, found ?? null);
}

// The person prompted after the automatic handoff, so the conversation goes on past its file: the mod deletes it. While
// the handoff's turn still runs its file may not be written yet, and the prompt after this one deletes it.
async function dropHandoff($: EngineInterface): Promise<void> {
  await findHandoff($);
  if (!wrote?.at) return;
  const { path, at } = wrote;
  wrote = undefined;
  remember($);
  // A file written again since, by a handoff of the person's own in the same minute say, is no longer the mod's.
  const stat = await $.fs.stat(path).catch(() => undefined);
  if (stat?.kind !== "file" || stat.mtimeMs !== at) return;
  const { exitCode, stderr } = await $.process.run(["rm", "-f", "--", path], { timeoutMs: 10_000 }).catch((err) => ({ exitCode: 1, stderr: String(err instanceof Error ? err.message : err) }));
  const now = await $.clock.now();
  if (exitCode !== 0) {
    traceHandoff($, now, `your prompt went on past the handoff, deleting ${path} failed: ${stderr.trim()}`);
    $.ui.toast(`cockpit: deleting the handoff file ${path} failed: ${stderr.trim()}`);
    return;
  }
  traceHandoff($, now, `your prompt went on past the handoff, ${path} deleted`);
  $.ui.toast(`cockpit: deleted the handoff file ${path}, since the conversation went on past it.`);
  await findHandoff($);
}

// Once this session wrote a handoff, the line that weighs the two ways on: the next prompt here, which writes the whole
// conversation to the cache again, against a fresh session from the handoff file, a button. While the cache is warm it
// shows only until the person's next prompt, which a handoff written while they were away has not met yet. A handoff
// that later requests have moved past is not offered, cold or warm: a fresh session from it would lose what came after.
async function freshStartLine($: EngineInterface, ui: Ui) {
  if (!freshStart || (await dismissed($, "fresh"))) return undefined;
  const { value: tokens } = await $.state.get(TOKENS);
  const { value: handoff } = await $.state.get(HANDOFF);
  const { value: sent } = await $.state.get(SENT);
  const c = tokens?.cache;
  if (!c || !handoff || Math.max(c.at, sent ?? 0) > handoff.at + HANDOFF_GRACE_MS) return undefined;
  const cold = cacheLeft(c, sent, Math.floor((await $.clock.now()) / 1000)) <= 0;
  if ((!cold && handoff.at < promptAt) || (await agentsAtWork($))) return undefined;
  // ponytail: priced at this conversation's write rate, the handoff at 4 bytes a token; the new session's system
  // prompt is likely read from a cache other sessions keep warm, so this is an upper bound.
  const fresh = c.write === undefined || c.prompt === 0 ? undefined : (c.write * (c.base + handoff.bytes / 4)) / c.prompt;
  // Offered only while it costs less than the next prompt here: once cold, the whole conversation written again; while
  // warm, read, at a 12.5th (5m, 0.1x) to an 80th (1h, Fable 5.1's 0.025x) of the write price, so a warm cache rarely loses. Unpriced, it cannot be weighed.
  const next = cold ? c.write : c.read;
  if (fresh === undefined || next === undefined || fresh >= next) return undefined;
  // A line of its own under the engine's, a red $ in the column of its mode glyph. The prices are the context; the
  // button names the action alone.
  return notice(ui, "$", color("cache.cold.from"), [
    ui.Text({ dimColor: true, children: cold ? ` Cache cold: next message ${usd(c.write)}, fresh start ~${usd(fresh)} ` : ` Handoff written: fresh start ~${usd(fresh)} ` }),
    button(ui, "resume", "main", "\uf15c", "Start fresh", () => void resumeFrom($, handoff.path)),
    dismissButton($, ui, "fresh"),
  ]);
}

// From the context having used COMPACT_HINT_AT of the smart zone on, the line that offers to compact: recall is precise
// only inside the zone, and a compaction swaps the conversation for its summary. Not drawn with no smart zone.
async function compactLine($: EngineInterface, ui: Ui) {
  const { Text, Link } = ui;
  const { value: usage } = await $.state.get(USAGE);
  const used = usage?.context.tokens;
  if (!compactHint || compacting || (await dismissed($, "compact")) || smartZone <= 0 || used === undefined || used < smartZone * COMPACT_HINT_AT) return undefined;
  return notice(ui, "\u25c6", color("notice"), [
    Text({ dimColor: true, children: used >= smartZone ? " You're out of the " : " You're nearly out of the " }),
    Link({ href: SMART_ZONE_URL, children: Text({ color: hex(color("notice")), underline: true, children: "Smart zone" }) }),
    Text({ dimColor: true, children: used >= smartZone ? `. Same model, ${DUMB_ZONE_DEPTHS.find(([upTo]) => used / smartZone < upTo)?.[1] ?? "very deep into"} the dumb zone now. ` : ". " }),
    button(ui, "compact", "main", "\uf066", "Compact", () => void compactSession($)),
    dismissButton($, ui, "compact"),
  ]);
}

// Seconds from now until a limit at `used` percent reaches `target`, at the rate its window has run at since it began
// (`share` of it passed as of now). Zero or less is already due.
function hitInOf(limit: (typeof LIMITS)[number], used: number, share: number, target: number): number {
  return (share * limit.seconds * (target - used)) / used;
}

// Seconds from now until a limit reaches its target, when that comes before it resets, even if it is already due: the
// run-out warning's condition. Nothing for a limit without a pace, without a reset still to come, or at 0% or 100%.
function forecastOf({ limit, found, pace, resetsAtMs, target }: LimitReading, now: number): number | undefined {
  if (!pace || resetsAtMs === undefined || resetsAtMs <= now || found.percentUsed <= 0 || found.percentUsed >= 100) return undefined;
  const hitIn = hitInOf(limit, found.percentUsed, pace.share, target);
  return hitIn < (resetsAtMs - now) / 1000 ? hitIn : undefined;
}

// A limit's pace at `now`: r is the percent used over the share of the window passed times the target, 1 when the use
// reaches the target just as the window resets. `par` is that product as a share of the allowance, what the target would
// have used by now; at a target of 100% it is the share passed. Both windows begin at their reset time minus their
// length, the share counting nights and idle hours alike. None without a reset time, with the reset not ahead of now, or
// with a share passed outside (0, 1]: a window not begun.
function paceOf(limit: (typeof LIMITS)[number], found: StatusLimit, now: number, target: number): { r: number; share: number; par: number } | undefined {
  if (!found.resetsAt || Date.parse(found.resetsAt) <= now) return undefined;
  const share = 1 - (Date.parse(found.resetsAt) - now) / 1000 / limit.seconds;
  if (!(share > 0 && share <= 1)) return undefined;
  // target / 100 first: at 100 that is exactly 1, so the par is exactly the share and the lanes and notch draw as before.
  return { r: found.percentUsed / (share * target), share, par: share * (target / 100) };
}

// The surface's width where it has not measured one: a terminal's classic 80 columns.
const FALLBACK_COLUMNS = 80;
// The columns the engine keeps free each side of the lines under the prompt, two each side: the viewport is the whole
// surface, so the lines there have this many fewer.
// shortcut: measured on a terminal on 2026-12-05, the PromptHint props name no width; read it from the engine once they do.
const HINT_INSET = 4;

// The explanation line: unlike the offers it takes a line whether or not it has something to show, and always exactly
// one row, so a hover, the pointer moving between tags, or the warning coming or going never moves the lines around it.
// With nothing to show it is blank, or while the order pane shows, a dim line naming it. Over it, hidden until its tag's
// hover scope is hovered, each shown tag's explanation.
async function explainLine($: EngineInterface, ui: Ui, ordering: boolean, columns: number) {
  // One live reading for the warning and the explanations, so they agree to the second; the order pane's samples reach
  // the explanations only.
  const live = await snapshotOf($, false);
  const s = live && ordering ? withSamples(live) : live;
  const shown = runOutWarning(ui, live, columns) ?? (ordering ? namingLine(ui, `${LABELS.explain}: the run-out warning shows here`, { cut: true }) : undefined);
  const texts = s ? explanations(s) : {};
  // Laid over the line after what it shows, on the grey, so a revealed explanation hides the warning beneath it.
  const grey = hex(color("empty"));
  const overlays = STATUS_ROW.flatMap((tag) => {
    const tiers = texts[tag];
    if (tiers === undefined || !isShown(tag)) return [];
    return [ui.Box({ position: "absolute", top: 0, left: 0, width: "100%", minHeight: "100%", display: "none", backgroundColor: grey, hover: { scope: explainScope(tag), display: "flex" }, children: [ui.Text({ backgroundColor: grey, wrap: "truncate-end", children: tierAt(tiers, columns) })] })];
  });
  return ui.Box({ key: "explain", flexDirection: "row", width: "100%", height: 1, children: [...(shown ? [ui.Box({ width: "100%", flexDirection: "column", children: [shown] })] : []), ...overlays] });
}

// The first of the tiers, longest first, whose characters fit `width` columns; with none that does, the shortest, which
// its Text's `truncate-end` cuts at the edge with `…`. Characters are counted, not cells: a glyph two cells wide gets
// cut a column early by the engine rather than wrapped.
const tierAt = (tiers: string[], width: number) => tiers.find((tier) => [...tier].length <= width) ?? tiers.at(-1) ?? "";

// An explanation's four tiers, full first, each no longer than the one above it: a tier whose wording comes out longer for
// the values at hand reads as the tier above, so the shortest shown when none fits is never longer than one that would.
function tiers(...words: string[]): string[] {
  const kept: string[] = [];
  for (const tier of words) {
    const above = kept.at(-1);
    kept.push(above !== undefined && [...tier].length > [...above].length ? above : tier);
  }
  return kept;
}

// Each status tag's explanation, for a tag the snapshot draws, as its tiers: the full text first, then shorter ones.
function explanations(s: Snapshot): Partial<Record<StatusTag, string[]>> {
  const out: Partial<Record<StatusTag, string[]>> = {};
  const t = s.tokens;
  const { context } = s.usage;
  for (const [tag, badge] of [["limit_7d", "7d"], ["limit_5h", "5h"]] as const) {
    const reading = limitOf(s, badge);
    if (!reading) continue;
    out[tag] = limitWords(reading, s.now * 1000, { classic: limitStyle === "classic" });
  }
  const credits = creditsShown(s);
  if (credits) {
    out.credits = creditsWords(credits, s);
  }
  if (context.tokens !== undefined && context.window > 0) {
    const usable = usableOf(context, s.compactAt);
    const left = formatTokens(usable - context.tokens);
    const of = formatTokens(usable);
    out.context = tiers(`Context: ${left} tokens left of ${of}.`, `Context: ${left} tokens left of ${of}.`, `${left} tokens left of ${of}`, `${left}/${of} left`);
  }
  if (s.turns !== undefined) out.turns = turnsWords(s.turns, s);
  // Merged, the turns explanation names the subagents instead, as the agent_turns tag draws nothing.
  const agentTurns = mergeTurns ? undefined : agentTurnsOf(s);
  if (agentTurns) out.agent_turns = agentTurnsWords(agentTurns);
  if (t) {
    const { all, spend } = costsOf(t, mergeCosts);
    const split = (s.usedUp?.length ?? 0) > 0;
    const who = all ? "Main session and subagents" : "Main session";
    // The account-wide credits figure cannot be told apart per session, so the same sentence ends every split explanation's full tier.
    const charged = usageLookup && s.credits && s.creditsBase ? ` Usage credits charged on the account since this session's first successful lookup: ${amountOf(s.credits.spent - s.creditsBase.spent, s.credits)}.` : "";
    out.tokens = costWords(who, all ? "All" : "Main", spend, split, charged);
    if (t.agents.count > 0 && !all) out.agents = costWords("Subagents", "Subagents", t.agents, split, charged);
  }
  const c = t?.cache;
  if (c) {
    const left = cacheLeft(c, s.sent, s.now);
    const write = usd(c.write);
    if (left > 0) {
      const time = warmFor(c, left);
      const read = usd(c.read);
      out.cache = tiers(`Cache warm for ${time}: the next prompt reads it for ${read}. Once cold, writing it again costs ${write}.`, `Cache warm for ${time}: next prompt ${read}, once cold ${write}.`, `Warm ${time}: ${read}, cold ${write}`, `${time} · ${read} · cold ${write}`);
    } else out.cache = tiers(`Cache cold: the next prompt writes it again for ${write}.`, `Cache cold: the next prompt costs ${write}.`, `Cold: next prompt ${write}`, `cold ${write}`);
  }
  const main = t?.hits && cacheHitsWords(t.hits, s.now * 1000);
  if (main) out.cache_hits = main;
  if (s.agentHits) out.agent_cache_hits = agentCacheHitsWords(s.agentHits, s.now * 1000);
  return out;
}

// The agent_cache_hits tag's explanation as its tiers, full first: the subagents running, then their requests' parts.
function agentCacheHitsWords({ running, hits }: NonNullable<Snapshot["agentHits"]>, nowMs: number): string[] {
  const p = hitsWords(hits, "agent_cache_hits", "among them", nowMs);
  const head = `Subagents' cache hits: ${running} running`;
  if (!p.rate) return tiers(`${head}, no request yet.`, `${head}, no request yet.`, `Subagents' hits: ${running} running, no request yet`, `${running} running`);
  return tiers(`${head}, their last request ${p.read} ${p.busts} ${p.sparks}`, `${head}, last request ${p.rate}%. ${p.shorterBusts} ${p.shorterSparks}`, `Subagents' hits: ${running} running, last ${p.rate}%, ${p.shortBusts}`, `${running} running · ${p.rate}% · ${p.valuesBusts}`);
}

// The cache_hits tag's explanation as its tiers, full first, merged or the main conversation's; none before its first request.
function cacheHitsWords(h: StatusHits, nowMs: number): string[] | undefined {
  const p = hitsWords(h, "cache_hits", "this session", nowMs);
  if (!p.rate) return undefined;
  const [who, shortWho] = mergeCacheHits ? ["Cache hits with subagents", "Hits with subagents"] : ["Cache hits", "Hits"];
  return tiers(`${who}: the last request ${p.read} ${p.busts} ${p.sparks}`, `${who}: last request ${p.rate}%. ${p.shorterBusts} ${p.shorterSparks}`, `${shortWho}: last ${p.rate}%, ${p.shortBusts}`, `${p.rate}% · ${p.valuesBusts}`);
}

// A sparkline tag's explanation in parts: what its newest request read, none before one; the busts it counts, `where`;
// and the range its sparks run over. The full tier's parts, then each shorter tier's words for the busts and the sparks,
// named by their tier.
function hitsWords(h: StatusHits, tag: HitsTag, where: string, nowMs: number) {
  const newest = h.points.at(-1);
  const rate = newest && percent(newest.rate);
  const { range } = hitsRange(drawnPoints(h, tag));
  const { count, at, usd: cost } = h.busts;
  // The latest bust by the person's clock, its date too on an earlier day. A bust is past, so it is cut to its minute
  // before dateClock, whose rounding is for resets: 3:14:40 PM reads 3:14 PM, not a minute the clock has not reached.
  const clock = at === undefined ? "" : dateClock(Math.floor(at / 60_000) * 60_000, nowMs);
  const when = at === undefined ? "" : `${count === 1 ? "at" : "the last at"} ${clock}`;
  // A cost only while every counted bust is priced: one unpriced makes the sum unknown.
  const paid = cost === undefined ? "" : `, wrote the cache again for ${usd(cost)}`;
  const counted = `${count} ${count === 1 ? "bust" : "busts"}`;
  const busts = count === 0 ? `No busts ${where}.` : `${counted} ${where}, ${when}${paid}.`;
  return {
    rate,
    read: rate && `read ${rate}% of its prompt from the cache.`,
    busts,
    sparks: range === undefined ? "Every request drawn read under 50%, in red." : `Sparks run from ${percent(range.lo)}% to ${percent(range.hi)}%, red under 50%.`,
    shorterBusts: count === 0 ? "No busts." : `${counted}, ${when}${cost === undefined ? "" : `, ${usd(cost)}`}.`,
    shorterSparks: range === undefined ? "All drawn under 50%." : `Sparks ${percent(range.lo)}% to ${percent(range.hi)}%.`,
    shortBusts: count === 0 ? "no busts" : count === 1 ? `1 bust at ${clock}` : `${counted}, last ${clock}`,
    valuesBusts: count === 0 ? "no busts" : `${counted} · ${clock}`,
  };
}

// A hit rate to one decimal, but never up to 100.0% short of a whole prompt read, which would hide its writes.
const percent = (rate: number) => (rate < 100 ? Math.min(rate, 99.9) : 100).toFixed(1);

// A limit tag's explanation as its tiers, full first. The full tier: its badge and percent used, rounded as the gauge's
// badge and the run-out warning round it, then one sentence that names the reset by its clock time. Only a run-out is
// counted as a time from now: it is the target less the percent used, at the rate the window has run at so far. A run-out
// under a minute from now, or already due, runs out "any moment" and the whole time to the reset precedes it: a countdown
// would read it as 0m.
// `classic` draws no pace and no pause, so its sentence is the one a limit without either gets: its own reset alone.
// With no cover and no lookup result, a used-up window or the paused 5h says when the refusal it rests on found usage credits unavailable.
// The run-out warning asks for the over-pace sentence (`overPace`) on a limit just over its pace too, which a hover reads as on pace.
function limitWords({ limit, found, pace, paused, resetsAtMs, cover, refusal, endsAt, target, bound }: LimitReading, now: number, { classic = false, overPace = false } = {}): string[] {
  // The full and shorter tiers open with `head`, the short and values-only ones with `shortHead`.
  const head = `${limit.badge} at ${Math.round(found.percentUsed)}%`;
  const shortHead = `${limit.badge} ${Math.round(found.percentUsed)}%`;
  const shownPace = classic ? undefined : pace;
  const shownPause = classic ? undefined : paused;
  const ahead = (ms: number | undefined) => (ms !== undefined && ms > now ? ms : undefined);
  // The 7d at 100% is used up, and so is the 5h, which classic does not pause and reads as it would anywhere. Both name the
  // reset that ends the block: the latest of the resets of the windows at 100%, their own only when it is that one.
  // Credits cover either window in every style; with no lookup, classic keeps the 5h's ordinary sentence.
  if (cover && found.percentUsed >= 100 && (cover === "credits" || limit.badge === "7d" || !classic)) {
    const clock = clockAhead(endsAt, now);
    if (cover === "credits") return tiers(`${head}: used up, usage credits cover you${ledClock(" until it resets at", clock)}.`, `${head}: used up, credits cover you${ledClock(" until", clock)}.`, `${shortHead}: credits cover you${ledClock(" until", clock)}`, `${shortHead} · credits${ledClock(" ·", clock)}`);
    return tiers(`${head}: used up, work goes on${ledClock(" until it resets at", clock)}.`, `${head}: used up, work goes on${ledClock(" until", clock)}.`, `${shortHead}: work goes on${ledClock(" until", clock)}`, `${shortHead} · on${ledClock(" ·", clock)}`);
  }
  if (refusal && !shownPause && found.percentUsed >= 100 && (limit.badge === "7d" || !classic)) {
    const clock = clockAhead(endsAt, now);
    return tiers(`${head}: used up, ${refusal.said}${ledClock(", it resets at", clock)}.`, `${head}: used up, ${refusal.said}, resets${ledClock(" at", clock)}.`, `${shortHead}: used up, resets${ledClock("", clock)}`, `${shortHead} · used up${ledClock(" ·", clock)}`);
  }
  if (shownPause) {
    const sevenResets = ahead(shownPause.until);
    // The 5h at 100% too: the pause ends at the latest of their resets, the 5h's own named only when it is that one.
    const ends = ahead(endsAt);
    // The 7d pauses the 5h, so the 7d's refusal is the one that explains it.
    const why = refusal ? `, ${refusal.said}` : "";
    if (sevenResets !== undefined && ends !== undefined && ends > sevenResets) {
      const clock = resetClock(ends, now);
      return tiers(`${head}: it is paused until the 7d and the 5h reset at ${clock}${why}.`, `${head}: paused until both reset at ${clock}.`, `${shortHead}: paused until ${clock}`, `${shortHead} · paused · ${clock}`);
    }
    const clock = clockAhead(sevenResets, now);
    return tiers(`${head}: it is paused until the 7d resets${ledClock(" at", clock)}${why}.`, `${head}: paused until the 7d resets${ledClock(" at", clock)}.`, `${shortHead}: paused${ledClock(" until", clock)}`, `${shortHead} · paused${ledClock(" ·", clock)}`);
  }
  const until = ahead(resetsAtMs);
  if (until === undefined) return tiers(`${head}.`, `${head}.`, shortHead, shortHead);
  const reset = resetClock(until, now);
  if (!shownPace) return tiers(`${head}: it resets at ${reset}.`, `${head}: resets at ${reset}.`, `${shortHead}: resets ${reset}`, `${shortHead} · ${reset}`);
  // A bounded 5h names the 7d, which its target is the 7d's worth of: at the 5h's pace the 7d runs out when the 5h reaches
  // its target, and what the 5h would still use by the reset costs the 7d k per point.
  if (!overPace && Math.abs(shownPace.r - 1) <= 0.05) {
    if (bound) return tiers(`${head}: at this 5h pace the 7d runs out as the 5h resets at ${reset}.`, `${head}: the 7d runs out as the 5h resets at ${reset}.`, `${shortHead}: 7d out at ${reset}`, `${shortHead} · 7d out · ${reset}`);
    return tiers(`${head}: at this pace it reaches its target as it resets at ${reset}.`, `${head}: on pace to reach its target at ${reset}.`, `${shortHead}: on pace, resets ${reset}`, `${shortHead} · on pace · ${reset}`);
  }
  if (shownPace.r < 1) {
    const unused = Math.round((1 - shownPace.r) * 100);
    if (!bound) return tiers(`${head}: at this pace it resets at ${reset} with ~${unused}% unused.`, `${head}: resets at ${reset} with ~${unused}% unused.`, `${shortHead}: ~${unused}% unused at ${reset}`, `${shortHead} · ~${unused}% unused · ${reset}`);
    const sevenLeft = Math.round(100 - bound.sevenUsed - bound.k * (found.percentUsed / shownPace.share - found.percentUsed));
    return tiers(`${head}: at this 5h pace the 7d still has ~${sevenLeft}% left when the 5h resets at ${reset}.`, `${head}: the 7d has ~${sevenLeft}% left when the 5h resets at ${reset}.`, `${shortHead}: 7d ~${sevenLeft}% left at ${reset}`, `${shortHead} · 7d ~${sevenLeft}% left · ${reset}`);
  }
  const left = (until - now) / 1000;
  const hitIn = hitInOf(limit, found.percentUsed, shownPace.share, target);
  const runsOut = hitIn >= 60 ? `runs out in ${countdown(hitIn)}, ${countdown(left - hitIn)}` : `runs out any moment, ${countdown(left)}`;
  // The short tier's words for the run-out, and the values-only tier's, which says a run-out any moment is due now.
  const shortRunsOut = hitIn >= 60 ? `out in ${countdown(hitIn)}` : "out any moment";
  const valuesRunsOut = hitIn >= 60 ? shortRunsOut : "out now";
  if (bound) return tiers(`${head}: at this 5h pace the 7d ${runsOut} before the 5h resets at ${reset}.`, `${head}: the 7d ${runsOut} before the 5h resets at ${reset}.`, `${shortHead}: 7d ${shortRunsOut}, 5h resets ${reset}`, `${shortHead} · 7d ${valuesRunsOut} · ${reset}`);
  return tiers(`${head}: at this pace it ${runsOut} before it resets at ${reset}.`, `${head}: ${runsOut} before it resets at ${reset}.`, `${shortHead}: ${shortRunsOut}, resets ${reset}`, `${shortHead} · ${valuesRunsOut} · ${reset}`);
}

// The run-out warning, for the limit that reaches its target soonest before it resets: the pace is the whole window's so
// far, idle nights included, so it is the one to plan by, not a burst's. It reads each limit as its tag does, so a refused
// limit, at 100%, and a paused 5h, with no pace, never warn, and says what the limit's explanation says. On one row of
// `columns`: the mark, then the tier that fits the columns left after it and its space, cut with `…` when none does.
function runOutWarning(ui: Ui, s: Snapshot | undefined, columns: number) {
  if (!limitForecast || !s) return undefined;
  const now = s.now * 1000;
  const [first] = LIMITS.flatMap(({ badge }) => {
    const reading = limitOf(s, badge);
    const hitIn = reading && forecastOf(reading, now);
    return reading && hitIn !== undefined ? [{ reading, hitIn }] : [];
  }).sort((a, b) => a.hitIn - b.hitIn);
  if (!first) return undefined;
  const words = tierAt(limitWords(first.reading, now, { overPace: true }), columns - [...WARN_MARK].length - 1);
  // The mark keeps its column however long the words, which the engine cuts instead.
  return ui.Box({ flexDirection: "row", children: [ui.Box({ flexShrink: 0, children: [ui.Text({ color: hex(color("notice")), children: WARN_MARK })] }), ui.Text({ dimColor: true, wrap: "truncate-end", children: ` ${words}` })] });
}

// Whether the person dismissed this offer, and the dismissal still holds: for the rest of the session, or dismissFor ms.
async function dismissed($: EngineInterface, offer: Offer): Promise<boolean> {
  const { value } = await $.state.get(DISMISSED);
  const at = value?.[offer];
  return at !== undefined && (dismissFor === 0 || (await $.clock.now()) - at < dismissFor);
}

// The mod's drawing pieces, so each thing looks the same wherever it is drawn: panes, their sections, sentences that
// wrap, the offer lines, and buttons.

// A pane: its title, bold, what it is for, dim, then what it holds, one under another.
function pane({ Box, Text }: Ui, title: string, about: string, children: Parts) {
  return Box({ flexDirection: "column", children: [Text({ bold: true, children: title }), Text({ dimColor: true, children: about }), ...children] });
}

// A section of a pane: a blank line, its heading, bold, and what it is for, dim, when it says.
function section({ Box, Text }: Ui, heading: string, about?: string): Parts {
  return [Box({ height: 1 }), Text({ bold: true, children: heading }), ...(about ? [Text({ dimColor: true, children: about })] : [])];
}

// Text and buttons on one line; too narrow for all of it, the text wraps and a button goes whole to the next line.
function sentence({ Box }: Ui, children: Parts) {
  return Box({ flexDirection: "row", flexWrap: "wrap", children });
}

// An offer: its mark in its colour, then the sentence.
function notice(ui: Ui, mark: string, rgb: RGB, children: Parts) {
  return sentence(ui, [ui.Text({ color: hex(rgb), children: mark }), ...children]);
}

// A button in the mod's own face, which it keeps whole: one Text, so a pointer over it inverts all of it, bars included.
// The half blocks are its first and last characters, the label's colour against the fill.
function button({ Box, Button, Text }: Ui, key: string, kind: "main" | "secondary", icon: string, label: string | undefined, onPress: () => void) {
  const look = buttonLook(kind);
  const face = Text({ color: hex(look.label), backgroundColor: hex(look.fill), children: `▌ ${icon}${label ? ` ${label}` : ""} ▐` });
  return Box({ flexShrink: 0, children: [Button({ key, plain: true, onPress, children: face })] });
}

// The secondary button after an offer's: hides the offer. The state is the session's, so a reload keeps it hidden.
function dismissButton($: EngineInterface, ui: Ui, offer: Offer) {
  return button(ui, "dismiss", "secondary", "\u2715", undefined, async () => {
    const { value } = await $.state.get(DISMISSED);
    await $.state.set(DISMISSED, { ...value, [offer]: await $.clock.now() });
    $.ui.invalidate("ui.render");
  });
}

async function compactSession($: EngineInterface): Promise<void> {
  try {
    await $.command.run({ command: "compact" });
  } catch (err) {
    $.ui.toast(`cockpit: compacting failed: ${err instanceof Error ? err.message : err}`);
  }
}

// The cold cache's button: rather than write the whole conversation to the cache again, a fresh session that starts
// from the handoff file.
async function resumeFrom($: EngineInterface, path: string): Promise<void> {
  try {
    await $.command.run({ command: "clear" });
    // Not asUser: the model reads it under the plugin's name, so whatever the file's name holds cannot pass as the person's words.
    await $.prompt.submit({ text: `Continue from the handoff in ${path}: read it, then pick up the work where it leaves off.` });
  } catch (err) {
    $.ui.toast(`cockpit: starting from the handoff failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function configDir($: EngineInterface): Promise<string> {
  return (await $.env.get("CLAUDE_CONFIG_DIR")) ?? `${await $.env.get("HOME")}/.claude`;
}

// A session's start, or a /clear's: the times the person's prompt stretched (none in a cleared session), the tick, and
// the first readings.
async function startSession($: EngineInterface): Promise<void> {
  const { value: stretch } = await $.state.get(STRETCH);
  ({ promptAt, handoffAt, compactedAt, wrote } = stretch ?? { promptAt: 0, handoffAt: 0, compactedAt: 0, wrote: undefined });
  if (handoffSkillIgnored) {
    handoffSkillIgnored = false;
    $.ui.toast(`cockpit: the handoff_skill option is not a skill name such as plugin:skill, so it was ignored and the handoff runs ${HANDOFF_COMMAND}.`);
  }
  // A reload of the module finds the time already in the state, and keeps it.
  if ((await $.state.get(SEEN_AT)).value === undefined) await $.state.set(SEEN_AT, await $.clock.now());
  tick?.cancel();
  phase = 0;
  frames = 0;
  prFor = undefined;
  // A copy of this module loaded before a /reload-plugins kept its tick running in the same session, and wrote its
  // own (older) state shapes over this one's. The latest load stands in the state: an older copy's tick stops itself.
  // A random id tells the loads apart, with no clock read.
  const load = Math.random();
  await $.state.set(LOAD, load);
  const own = (tick = $.clock.every(FRAME_MS, () => {
    void $.state.get(LOAD).then(({ value }) => value !== load && own.cancel());
    const steps = EFFORT_STEPS[String(effort)] ?? HIGH_STEPS;
    phase = (phase + (FRAME_MS / 1000) * steps * STEP_CYCLES_PER_SECOND) % 1;
    // A value that differs each frame draws again what reads TICK; none of its readers keeps it, so it need not be a time.
    void $.state.set(TICK, ++frames);
    // Read every frame, so a /model switch shows within a frame instead of when the next turn ends.
    void $.session.model().then((model) => $.state.set(MODEL, model));
    void readTurns($);
    if (frames % (POLL_MS / FRAME_MS) === 0) poll($);
    if (frames % (REJECTED_POLL_MS / FRAME_MS) === 0) refreshRejected($);
  }));
  try {
    idleCompaction = (await $.settings.read()).idleCompaction !== false;
  } catch {
    // The settings did not read: Claude Code's own default, on, stands.
  }
  await refresh($);
  refreshTokens($);
  refreshGit($);
  refreshRejected($);
}

async function refresh($: EngineInterface): Promise<void> {
  await setUsage($, await $.session.usage());
  await $.state.set(MODEL, await $.session.model());
  await readTurns($);
  await readCompactAt($);
}

// Every usage reading is written here, so each one also measures k.
async function setUsage($: EngineInterface, { context, rateLimits }: StatusUsage): Promise<void> {
  const { value: before } = await $.state.get(USAGE);
  await $.state.set(USAGE, { context, rateLimits });
  await measureK($, rateLimits);
  await recordUsedUp($, before?.rateLimits, rateLimits);
}

// A poll and a response can both write a reading at once; one at a time keeps them from opening the same interval twice.
let recording: Promise<void> = Promise.resolve();

// The intervals in which a 5h or 7d window read 100%, a refusal that has not reset included, each at the clock time of the
// reading it was seen in. A window whose reset has passed no longer reads 100%, though the last response still says so:
// the session hears its figures only in its responses. An interval stays open while any window reads 100%, and closes at
// the reset after which none does, or at the first reading in which none does, whichever comes first.
function recordUsedUp($: EngineInterface, previous: StatusLimit[] | undefined, rateLimits: StatusLimit[]): Promise<void> {
  const job = async () => {
    const now = await $.clock.now();
    const { value: rejected } = await $.state.get(REJECTED);
    const { value: intervals = [] } = await $.state.get(USED_UP);
    const open = intervals.at(-1)?.to === undefined ? intervals.at(-1) : undefined;
    const reading = usedUpWindows(rateLimits, rejected, now).filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
    if (reading.length > 0) {
      if (!open) await $.state.set(USED_UP, [...intervals, { from: now }]);
      return;
    }
    if (!open) return;
    // The windows at 100% in the reading before: the interval ends at the latest of their resets, when that is past.
    const resets = usedUpWindows(previous ?? [], rejected, open.from).map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : Infinity));
    await $.state.set(USED_UP, [...intervals.slice(0, -1), { from: open.from, to: resets.length > 0 ? Math.min(now, Math.max(...resets)) : now }]);
  };
  return (recording = recording.catch(() => {}).then(job));
}

// k, the 7d percent that 1% of the 5h costs, from the 7d's rise over the 5h's since the first reading of this 5h
// window, the base. A new 5h window, or a 7d reset inside it, starts a new base and takes no sample. The latest sample
// stands. The reading is the one reported, not limitsOf's: a refusal's made-up reset time would start a new base.
async function measureK($: EngineInterface, rateLimits: StatusLimit[]): Promise<void> {
  const five = rateLimits.find((r) => r.kind === "five_hour");
  const seven = rateLimits.find((r) => r.kind === "seven_day");
  if (!five?.resetsAt || !seven?.resetsAt) return;
  const reading = { reset5h: Date.parse(five.resetsAt), reset7d: Date.parse(seven.resetsAt), p5: five.percentUsed, p7: seven.percentUsed };
  const { value: { k, base } = {} } = await $.state.get(PACE_K);
  const moved = (a: number, b: number) => Math.abs(a - b) >= RESET_MOVED_MS;
  if (!base || moved(reading.reset5h, base.reset5h) || moved(reading.reset7d, base.reset7d)) {
    await $.state.set(PACE_K, { k, base: reading });
    return;
  }
  // No sample without a positive 5h rise to divide by. A percent used has one decimal, so a small rise gives a noisy sample.
  // A negative sample, the 7d down from its base, would make k negative, which turns the 5h target below its use.
  const rise = reading.p5 - base.p5;
  if (rise <= 0) return;
  const sample = (reading.p7 - base.p7) / rise;
  if (sample > 0) await $.state.set(PACE_K, { k: sample, base });
}

// The token count the context runs to before auto-compaction, as Claude Code settles it: its auto-compaction threshold
// when that is on, else the window it measures against (the model's, or a compaction window set by the environment, the
// settings or the account). The summary breakdown is estimated locally and sends no request; read at the session's start
// and each turn's end. Left unset (a host without the breakdown), the bar runs to the model's whole window.
async function readCompactAt($: EngineInterface): Promise<void> {
  try {
    const breakdown = (await $.session.usage({ breakdown: "summary" })).context.breakdown;
    if (!breakdown) return;
    const at = breakdown.isAutoCompactEnabled && breakdown.autoCompactThreshold ? breakdown.autoCompactThreshold : breakdown.rawMaxTokens;
    await $.state.set(COMPACT_AT, at);
  } catch {
    // ponytail: nothing reports why the limit is missing; the whole window stands in.
  }
}

// The prompts sent this session; a refusal (a host without the count) leaves the tag out.
async function readTurns($: EngineInterface): Promise<void> {
  try {
    await $.state.set(TURNS, await $.session.turns());
  } catch {
    // ponytail: nothing reports why the count is missing.
  }
}

// USD per million tokens: input, 5m and 1h cache writes, cache reads, output; `over` is a dearer tier
// for prompts above `above` tokens (Haiku 5.5's, at 100,000).
type Rate = { i: number; w5: number; w1: number; r: number; o: number };
type Price = Rate & { over?: { above: number; rate: Rate } };

// The background jobs running now, by name; `again` asks one to run once more when it ends.
const running = new Map<string, { again: boolean }>();

// TEMPORARY: the PR fetches, read by the debug mod's /pr-trace pane; remove with the calls to trace.
const PR_TRACE = { plugin: "cockpit", key: "prTrace" } as const;
const traceLog: string[] = [];
function trace($: EngineInterface, msg: string): void {
  void $.clock.now().then((at) => {
    traceLog.push(`${new Date(at).toTimeString().slice(0, 8)} ${msg}`);
    return $.state.set(PR_TRACE, traceLog.slice(-200));
  });
}

// The handoff's gates while its window is open, read by the debug mod's /debug:handoff-trace pane. A line that repeats the
// last one is dropped, as the poll asks every 2 s.
const HANDOFF_TRACE = { plugin: "cockpit", key: "handoffTrace" } as const;
let lastHandoffTrace = "";
function traceHandoff($: EngineInterface, at: number, msg: string): void {
  if (msg === lastHandoffTrace) return;
  lastHandoffTrace = msg;
  void $.state.get(HANDOFF_TRACE).then(({ value = [] }) => $.state.set(HANDOFF_TRACE, [...value, `${new Date(at).toTimeString().slice(0, 8)} ${msg}`].slice(-200)));
}

// The usage lookup at a main turn's end: Anthropic's usage and account profile endpoints, called with the session's own
// credential, which the engine holds and attaches: the mod only ever has the handle `authorize` answers.
const ANTHROPIC_API = "https://api.anthropic.com";
function refreshCredits($: EngineInterface): void {
  if (usageLookup) serial("credits", () => lookupCredits($));
}

// Looks up the usage endpoint while the 5h or the 7d reads 100%, and the profile endpoint until one call answers. An
// answer the mod cannot read leaves the credits as they were.
async function lookupCredits($: EngineInterface): Promise<void> {
  const { value: usage } = await $.state.get(USAGE);
  const { value: rejected } = await $.state.get(REJECTED);
  const now = await $.clock.now();
  if (!usage || !windowUsedUp(usage.rateLimits, rejected, now)) return;
  const auth = await $.session.authorize();
  // No first-party login, or a key rather than a login: no request.
  if (auth?.kind !== "bearer") return;
  const { value: pace = { notBefore: 0, failures: 0 } } = await $.state.get(LOOKUP_PACE);
  if (now < pace.notBefore) return;
  let failures = pace.failures;
  await $.state.set(LOOKUP_PACE, { notBefore: now + LOOKUP_GAP_MS, failures });
  // A failed call of either endpoint waits a minute, and each further one in a row twice as long as the last, up to an hour.
  const failed = async () => {
    failures++;
    await $.state.set(LOOKUP_PACE, { notBefore: now + Math.min(LOOKUP_GAP_MS * 2 ** (failures - 1), LOOKUP_WAIT_MAX_MS), failures });
  };
  const get = async (path: string): Promise<unknown> => {
    try {
      const res = await $.http.fetch(`${ANTHROPIC_API}${path}`, { auth: auth.handle, headers: { "anthropic-beta": "oauth-2025-04-20" } });
      return res.ok ? parseJson(res.text) : undefined;
    } catch {
      // A request that errors or is refused (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC refuses one that carries auth) is a failed lookup, not an error in the row.
      return undefined;
    }
  };
  const credits = parseCredits(await get("/api/oauth/usage"), now);
  if (!credits) return failed();
  await $.state.set(CREDITS, credits);
  // The amount spent at the session's first successful lookup stands for the session: the credits charged since are measured from it.
  if ((await $.state.get(CREDITS_BASE)).value === undefined) await $.state.set(CREDITS_BASE, { spent: credits.spent });
  // A successful call ends the wait, so a profile call that fails after it starts the waits over at a minute.
  failures = 0;
  await $.state.set(LOOKUP_PACE, { notBefore: now + LOOKUP_GAP_MS, failures });
  const { value: known } = await $.state.get(BILLING);
  if (known !== undefined) return;
  const day = billingDayOf(await get("/api/oauth/profile"));
  if (day === undefined) return failed();
  await $.state.set(BILLING, day);
}

// A 5h or 7d window at 100%, a refusal that has not reset included.
function windowUsedUp(limits: StatusLimit[], rejected: Record<string, number> | undefined, nowMs: number): boolean {
  return usedUpWindows(limits, rejected, nowMs).length > 0;
}

// The 5h and 7d windows at 100%, a refusal that has not reset included.
function usedUpWindows(limits: StatusLimit[], rejected: Record<string, number> | undefined, nowMs: number): StatusLimit[] {
  return limitsOf(limits, rejected, nowMs).filter((r) => r.percentUsed >= 100 && LIMITS.some((l) => l.kind === r.kind));
}

// extra_usage, the only part of the usage response read, or none when it does not read. With extra usage off the amounts
// may be absent, so only an enabled account must have them.
function parseCredits(body: unknown, at: number): StatusCredits | undefined {
  const extra = isRecord(body) && isRecord(body.extra_usage) ? body.extra_usage : undefined;
  if (!extra || typeof extra.is_enabled !== "boolean") return undefined;
  const { is_enabled: enabled, used_credits: spent, monthly_limit: cap, decimal_places: decimals, currency, spend_limit_reached: capReached, disabled_reason: reason } = extra;
  const read = typeof spent === "number" && typeof cap === "number" && typeof decimals === "number" && typeof currency === "string";
  if (enabled && !read) return undefined;
  return {
    at,
    enabled,
    spent: typeof spent === "number" ? spent : 0,
    cap: typeof cap === "number" ? cap : 0,
    decimals: typeof decimals === "number" ? decimals : 2,
    currency: typeof currency === "string" ? currency : "",
    capReached: capReached === true,
    reason: typeof reason === "string" ? reason : null,
  };
}

// The billing day, the day of the month in UTC of the subscription's start date: the one field read from the profile.
function billingDayOf(body: unknown): number | undefined {
  const start = isRecord(body) && isRecord(body.organization) ? body.organization.subscription_created_at : undefined;
  const day = typeof start === "string" ? new Date(start).getUTCDate() : NaN;
  return Number.isNaN(day) ? undefined : day;
}

// One run of a job at a time, in the background; a request during one runs it again once it ends.
function serial(name: string, job: () => Promise<void>, onSkip?: () => void, onError?: (err: unknown) => void): void {
  const current = running.get(name);
  if (current) {
    current.again = true;
    onSkip?.();
    return;
  }
  const state = { again: false };
  running.set(name, state);
  void (async () => {
    try {
      do {
        state.again = false;
        await job();
      } while (state.again);
    } catch (err) {
      // ponytail: a failed run keeps the last figures; only a job that passes onError reports why.
      onError?.(err);
    } finally {
      running.delete(name);
    }
  })();
}

function refreshTokens($: EngineInterface): void {
  serial("tokens", async () => {
    prices ??= await fetchPrices($);
    await $.state.set(TOKENS, await scanTokens($));
  });
}

// What a merge or rebase midway leaves in the git dir.
const GIT_MARKERS = ["MERGE_HEAD", "rebase-merge", "rebase-apply"];
// The checkout's own git files a commit, checkout, stage, merge or rebase writes, under its git dir.
const GIT_DIR_FILES = ["HEAD", "index", "logs/HEAD", "FETCH_HEAD", ...GIT_MARKERS];
// The files a push, a fetch from any worktree, a new remote or pack-refs writes, in the repository's common git dir,
// which every worktree shares. reftable/tables.list is the reftable backend's ref list, missing under the files backend.
const COMMON_DIR_FILES = ["config", "packed-refs", "reftable/tables.list", "refs/remotes/origin/HEAD"];
// What the last scan named for the poll to read, nothing outside a repository: the paths to stat, the folder of remotes
// to list, and the branch whose copy under each listed remote is stat'd too. Then what the last scan read of them, the
// root and the current folder; and when the scan ran, by the engine's clock.
let watched: { paths: string[]; remotes: string; branch: string } = { paths: [], remotes: "", branch: "" };
let gitSeen: string | undefined;
let gitScanAt = -Infinity;
// The branch's base as the last scan read it, by the branch and HEAD's signature: each change to the reflog entry it
// comes from, a branch created, renamed or made again, changes one of the two.
let basedOffSeen: { key: string; from: string } | undefined;

// A path's kind, size and mtime, read with no process. Size beside mtime tells two writes in one millisecond apart. A
// read that rejects, a missing path above all, is one state of its own.
function statSignature($: EngineInterface, path: string): Promise<string> {
  return $.fs.stat(path).then((s) => `${s.kind}:${s.size}:${s.mtimeMs}`, () => "missing");
}

// The root, the current folder, each watched path's signature, and the remotes' names, sorted as a listing need not be.
async function gitSignature($: EngineInterface): Promise<string> {
  const missing = () => "missing";
  const stat = (path: string) => statSignature($, path);
  const { paths, remotes, branch } = watched;
  // Every remote, not only the one the last scan counted against: a branch no remote has yet counts against whichever
  // remote its first push creates a copy on. shortcut: a remote named with a `/` lists as its first part, so its copy
  // waits for the GIT_SCAN_MS scan.
  const copies = async () => {
    if (!remotes) return [];
    let names: string[];
    try {
      names = (await $.fs.list(remotes)).map((e) => e.name).sort();
    } catch {
      return [missing()];
    }
    return [names.join(" "), ...(await Promise.all(branch ? names.map((name) => stat(`${remotes}/${name}/${branch}`)) : []))];
  };
  const parts = await Promise.all([$.session.root().catch(missing), $.session.cwd().catch(missing), ...paths.map(stat), copies()]);
  return parts.flat().join("\n");
}

// A poll scans only when the signature moved since the last scan, or GIT_SCAN_MS has passed since it; otherwise it asks
// for the pull request on its own schedule. A scan under way asks once it stores: asking now would read the scan before
// it, and fetch the branch just switched away from.
async function pollGit($: EngineInterface): Promise<void> {
  const [now, seen] = await Promise.all([$.clock.now(), gitSignature($)]);
  if (now - gitScanAt >= GIT_SCAN_MS || seen !== gitSeen) refreshGit($);
  else if (!running.has("git")) refreshPr($);
}

function refreshGit($: EngineInterface): void {
  serial("git", async () => {
    gitScanAt = await $.clock.now();
    // Read before the scan, so a file written while it runs still differs at the next poll. The scan's own git calls run
    // with --no-optional-locks and write none of the watched files.
    const named = JSON.stringify(watched);
    let seen = await gitSignature($);
    try {
      await $.state.set(GIT, await scanGit($));
    } finally {
      // Stored even when the scan fails, which then waits for the 30 s scan rather than running on every poll. Paths the
      // scan named anew, as in the session's first scan, are read now.
      if (JSON.stringify(watched) !== named) seen = await gitSignature($);
      gitSeen = seen;
    }
    refreshPr($);
  }, () => trace($, "git job still running; poll folded into again"), (err) => trace($, `git job failed: ${err instanceof Error ? err.message : String(err)}`));
}

// The branch's pull request, on its own schedule from the last git scan stored: gh goes over the network, so it runs in
// a job of its own, and a slow answer holds no scan.
function refreshPr($: EngineInterface): void {
  serial("pr", async () => {
    const { value: git } = await $.state.get(GIT);
    if (!git) return;
    // statusline.zsh asked gh only for a branch on a remote that is not the default. Nor is it asked while no shown part
    // draws what it answers.
    const named = git.branch !== "" && git.branch !== "HEAD" && git.branch !== git.defaultBranch;
    const branch = named && !git.vsDefault && PR_TAGS.some(isShown) ? `${git.top}:${git.branch}` : "";
    const now = await $.clock.now();
    if (branch === prFor && now - prAt < (prBusy ? PR_BUSY_POLL_MS : PR_POLL_MS)) return;
    prFor = branch;
    prAt = now;
    const pr = branch ? await fetchPr($) : null;
    prBusy = (pr?.checks.pending ?? 0) > 0;
    trace($, `fetch branch=${branch || "-"} pr=${pr ? `#${pr.number} pending=${pr.checks.pending} ok=${pr.checks.success} fail=${pr.checks.failure}` : "null"}`);
    await $.state.set(PR, pr);
  }, undefined, (err) => trace($, `pr job failed: ${err instanceof Error ? err.message : String(err)}`));
}

async function fetchPrices($: EngineInterface): Promise<Record<string, Price> | undefined> {
  try {
    const res = await $.http.fetch(PRICING_URL);
    if (!res.ok) return undefined;
    const parsed = parsePrices(res.text);
    // Fewer than 6 model rows means the page's layout moved: price nothing rather than half.
    return Object.keys(parsed).length >= 6 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// The model table: | Model | Base input | 5m cache writes | 1h cache writes | Cache hits | Output |.
// A model's first row wins, as the page lists the price in effect first; "(for prompts over N tokens)" adds its tier.
function parsePrices(md: string): Record<string, Price> {
  const out: Record<string, Price> = {};
  for (const line of md.split("\n")) {
    const [label, ...rates] = line.split("|").slice(1, -1).map((c) => c.trim());
    if (label === undefined || rates.length < 5 || !line.includes("$")) continue;
    const key = label
      .replace(/\(.*/, "")
      .replace(/[*`]/g, "")
      .trim()
      .toLowerCase()
      .replace(/[ .]/g, "-")
      .replace(/[^a-z0-9-]/g, "");
    if (!key.startsWith("claude-")) continue;
    const [i = 0, w5 = 0, w1 = 0, r = 0, o = 0] = rates.slice(0, 5).map((c) => Number((/\$([\d.,]+)/.exec(c)?.[1] ?? "").replace(/,/g, "")));
    if (!(i > 0 && o > 0)) continue;
    const over = /over ([\d,]+) tokens/.exec(label)?.[1];
    const known = out[key];
    if (over && known && !known.over) known.over = { above: Number(over.replace(/,/g, "")), rate: { i, w5, w1, r, o } };
    else if (!known) out[key] = { i, w5, w1, r, o };
  }
  return out;
}

// The session's transcript and its subagents/ transcripts, one count per request.
// $.fs.read refuses a file over 4 MiB and a long session's transcript is more, so grep streams the usage lines.
async function scanTokens($: EngineInterface): Promise<StatusTokens> {
  const dir = await configDir($);
  const sid = await $.session.id();
  const main: StatusSpend = { tokens: 0, usd: 0, requests: 0, unpriced: 0, after: 0 };
  const agents: StatusSpend = { tokens: 0, usd: 0, requests: 0, unpriced: 0, after: 0 };
  // A request inside an interval counts as made after a window ran out. One before the mod first saw the session, or with no
  // timestamp, counts as plan use; an open interval runs to now.
  const { value: intervals = [] } = await $.state.get(USED_UP);
  const { value: seenAt = -Infinity } = await $.state.get(SEEN_AT);
  const afterWindow = (at: number) => at >= seenAt && intervals.some((i) => at >= i.from && (i.to === undefined || at < i.to));
  const agentIds = new Set<string>();
  const seen = new Set<string>();
  // The main conversation's latest request, and the TTL its latest cache write asked for: a read alone lives as long
  // as the write before it. ponytail: one TTL per request, 5m if any of it was written for 5m (the part that expires
  // first); the next prefix is the last request's, without the answer it got.
  let last: { at: number; prompt: number; model: string; speed: unknown } | undefined;
  let first: { at: number; prompt: number } | undefined;
  let ttl = 3_600;
  let ttlAt = -Infinity;
  // Every request's time, and the main ones' prompt and cache read: the label above is what a write was billed as, not
  // how long it lived, so a read after a long idle stretch settles the lifetime.
  const stamps: number[] = [];
  const mains: HitRequest[] = [];
  // Each subagent's requests, by its agentId.
  const subs: Record<string, HitRequest[]> = {};
  // Each compaction's time. A compaction swaps the conversation for its summary: the cached prefix before it is never
  // read again, and the first request after it finds no cache.
  const boundaries: number[] = [];
  const add = (line: string) => {
    const parsed = parseJson(line);
    if (!isRecord(parsed)) return;
    const row: TranscriptRow = parsed;
    if (row.subtype === "compact_boundary" && !row.agentId) boundaries.push(Date.parse(row.timestamp ?? ""));
    const u = row.message?.usage;
    if (row.type !== "assistant" || !isRecord(u)) return;
    const model = String(row.message?.model ?? "");
    // One line per content block, all of a request's sharing its requestId: count the first.
    const rid = row.requestId ?? row.uuid;
    if (!rid || seen.has(rid)) return;
    seen.add(rid);
    const counts = {
      inp: u.input_tokens ?? 0,
      out: u.output_tokens ?? 0,
      read: u.cache_read_input_tokens ?? 0,
      w5: u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0,
      w1: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    };
    // Claude Code's own <synthetic> messages carry a usage of nothing: no request was made.
    if (counts.inp + counts.out + counts.read + counts.w5 + counts.w1 === 0) return;
    const spend = row.agentId ? agents : main;
    if (row.agentId) agentIds.add(row.agentId);
    const at = Date.parse(row.timestamp ?? "");
    if (Number.isFinite(at)) stamps.push(at);
    const prompt = counts.inp + counts.read + counts.w5 + counts.w1;
    const request = { at, prompt, read: counts.read, write: requestCost(model, u.speed, { ...counts, inp: 0, out: 0, read: 0 }, prompt) };
    if (row.agentId && Number.isFinite(at)) (subs[row.agentId] ??= []).push(request);
    if (!row.agentId && Number.isFinite(at)) {
      mains.push(request);
      if (!last || at >= last.at) last = { at, prompt, model, speed: u.speed };
      if (!first || at < first.at) first = { at, prompt };
      if ((counts.w5 > 0 || counts.w1 > 0) && at >= ttlAt) {
        ttlAt = at;
        ttl = counts.w5 > 0 ? 300 : 3_600;
      }
    }
    spend.requests++;
    spend.tokens += counts.inp + counts.out + counts.read + counts.w5 + counts.w1;
    const usd = requestCost(model, u.speed, counts);
    if (usd === undefined) spend.unpriced++;
    else {
      spend.usd += usd;
      if (afterWindow(at)) spend.after += usd;
    }
  };
  let rest = "";
  const argv = ["find", `${dir}/projects`, "-path", `*${sid}*`, "-name", "*.jsonl", "-exec", "grep", "-h", "-e", '"usage"', "-e", '"compact_boundary"', "{}", "+"];
  for await (const { stream, text } of $.process.spawn({ argv })) {
    if (stream !== "stdout") continue;
    const lines = (rest + text).split("\n");
    rest = lines.pop() ?? "";
    lines.forEach(add);
  }
  add(rest);
  // A five-minute label whose cache a request read back whole after more than five minutes with no request of any kind
  // in between lived longer than the label: Claude Code's 5m writes on a subscription were read at 45 and 59 minutes.
  // ponytail: an hour is assumed, the longest the API offers; the read shows only that it outlived five minutes.
  mains.sort((a, b) => a.at - b.at);
  const outlived =
    ttl === 300 &&
    mains.some((m, i) => {
      const before = mains[i - 1];
      return before !== undefined && m.at - before.at > 300_000 && m.read >= 0.8 * before.prompt && !stamps.some((t) => t > before.at && t < m.at);
    });
  const compactedAt = Math.max(-Infinity, ...boundaries);
  // Each source keeps as many requests as any tag drawing it shows; merged, the merged tag cuts to its own length after
  // merging.
  const mergedCells = mergeCacheHits ? barCells.merged_cache_hits : 0;
  return {
    main,
    agents: { ...agents, count: agentIds.size },
    cache: last && last.at > compactedAt ? cacheOf(last, ttl, outlived ? 3_600 : ttl, first?.prompt ?? 0) : undefined,
    hits: hitsOf(mains, boundaries, Math.max(barCells.cache_hits, mergedCells)),
    bySubagent: Object.fromEntries(
      Object.entries(subs).flatMap(([id, requests]) => {
        const h = hitsOf(requests.sort((a, b) => a.at - b.at), [], Math.max(barCells.agent_cache_hits, mergedCells));
        // Marked as a subagent's, so the merged cache_hits tag draws them in the subagents' colours.
        return h ? [[id, { ...h, points: h.points.map((p) => ({ ...p, agent: true as const })) }]] : [];
      }),
    ),
  };
}

// A request as the sparklines read it: when it was made, its prompt and cache read in tokens, and what its cache writes cost.
type HitRequest = { at: number; prompt: number; read: number; write?: number };

// Of a conversation's requests, sorted by time: the newest `cells`, and the busts of them all, so one that scrolled out
// still counts; none before a request with a prompt. A bust reads under half its prompt from the cache. The first
// request and the first stamped after each compaction had no cache holding their prefix, so they draw and do not count:
// a subagent's first, and the main conversation's first and first after each of its compactions.
function hitsOf(requests: HitRequest[], boundaries: number[], cells: number): StatusHits | undefined {
  const drawn = requests.filter((m) => m.prompt > 0);
  if (drawn.length === 0) return undefined;
  const fresh = new Set([drawn[0], ...boundaries.map((b) => drawn.find((m) => m.at > b))]);
  const busts = drawn.filter((m) => 2 * m.read < m.prompt && !fresh.has(m));
  return {
    points: drawn.slice(-cells).map((m) => ({ at: m.at, rate: (m.read * 100) / m.prompt })),
    busts: { count: busts.length, at: busts.at(-1)?.at, usd: pricedSum(busts.map((m) => m.write)) },
  };
}

// The costs added up, or undefined once one is: an unpriced part makes the sum unknown.
function pricedSum(costs: (number | undefined)[]): number | undefined {
  return costs.reduce<number | undefined>((sum, cost) => (sum === undefined || cost === undefined ? undefined : sum + cost), 0);
}

// What the next prompt's cached prefix costs: read while the cache is warm, written again at the label's rate once cold.
// `ttl` is the label of the latest write, which prices it; `lives` how long the cache stays warm.
function cacheOf(last: { at: number; prompt: number; model: string; speed: unknown }, ttl: number, lives: number, base: number): StatusCache {
  const none = { inp: 0, out: 0, read: 0, w5: 0, w1: 0 };
  return {
    at: last.at,
    ttl: lives,
    read: requestCost(last.model, last.speed, { ...none, read: last.prompt }),
    write: requestCost(last.model, last.speed, ttl === 300 ? { ...none, w5: last.prompt } : { ...none, w1: last.prompt }),
    prompt: last.prompt,
    base,
  };
}

// Ported from statusline.zsh's sl_input_git; its PR checks (gh, over the network) stay out.
// Outside a repository only the folders show: zsh hid them there too, though they need no git.
async function scanGit($: EngineInterface): Promise<StatusGit> {
  const [root, cwd] = await Promise.all([$.session.root(), $.session.cwd()]);
  const exec = (args: string[]) => $.process.run(["git", "--no-optional-locks", ...args], { cwd });
  // Output whatever the exit: rev-parse prints what it resolved before a missing upstream fails it.
  const git = async (...args: string[]) => (await exec(args)).stdout.trim();
  const ok = async (...args: string[]) => (await exec(args)).exitCode === 0;

  const [commonDir = "", gitDir = "", top = "", branch = "", upstream = ""] = (
    await git("rev-parse", "--path-format=absolute", "--git-common-dir", "--absolute-git-dir", "--show-toplevel", "--abbrev-ref", "HEAD", "--abbrev-ref", "@{upstream}")
  ).split("\n");
  if (!gitDir) {
    watched = { paths: [], remotes: "", branch: "" };
    return { root, cwd, top: "", web: "", base: "", branch: "", defaultBranch: "", basedOff: "", worktree: "", ahead: 0, behind: 0, vsDefault: false, added: 0, deleted: 0, changed: 0, conflict: false };
  }
  const named = branch !== "" && branch !== "HEAD";
  const [defaultBranch, track, numstat, unmerged, midway, head] = await Promise.all([
    // ponytail: with no origin to name it, the branch new repositories start on stands in for the default, asked only
    // then; a repository whose main branch differs shows that branch as an ordinary one.
    git("symbolic-ref", "refs/remotes/origin/HEAD").then((ref) => ref.replace(/^refs\/remotes\/origin\//, "") || git("config", "init.defaultBranch")),
    // A branch need not live on origin (a fork's), so any remote's copy tracks it.
    upstream || (named ? git("for-each-ref", "--count=1", "--format=%(refname:short)", `refs/remotes/*/${branch}`) : ""),
    git("diff", "--numstat", "HEAD"),
    git("ls-files", "--unmerged"),
    Promise.all(GIT_MARKERS.map((f) => $.fs.exists(`${gitDir}/${f}`))),
    // Read before the reflog, so a branch made again after this read is keyed apart from the base read for it.
    statSignature($, `${gitDir}/HEAD`),
  ]);
  let main: Promise<string> | undefined;
  // Each default-branch ref tried, found or not, for the poll to watch: a fetch that creates or moves one changes
  // what the branch counts against.
  const tried = new Set<string>();
  const mainRef = () =>
    (main ??= (async () => {
      for (const b of [defaultBranch, "develop", "main", "master"]) {
        if (b) tried.add(`${commonDir}/refs/remotes/origin/${b}`);
        if (b && (await ok("rev-parse", "--verify", `origin/${b}`))) return `origin/${b}`;
      }
      return "";
    })());

  // No remote knows the branch: count against the default branch, which says nothing about what is pushed.
  const against = track || (await mainRef());
  const [remote = ""] = track.split("/");
  const web = track ? webUrl(await git("remote", "get-url", remote)) : "";
  const [ahead = 0, behind = 0] = against
    ? (await git("rev-list", "--left-right", "--count", `HEAD...${against}`)).split(/\s+/).map(Number)
    : [];

  let added = 0;
  let deleted = 0;
  let changed = 0;
  for (const line of numstat.split("\n")) {
    const [a, d] = line.split("\t");
    // A binary file's counts are "-".
    if (!a || a === "-" || d === "-") continue;
    added += Number(a);
    deleted += Number(d);
    if (Number(a) > 0 || Number(d) > 0) changed++;
  }

  // A merge or rebase midway, or unmerged paths; failing that, behind and an in-memory merge with the default branch fails.
  let conflict = midway.some(Boolean) || unmerged !== "";
  if (!conflict && behind > 0) {
    const target = await mainRef();
    if (target) conflict = !(await ok("merge-tree", "--write-tree", "HEAD", target));
  }

  let madeFrom = "";
  if (named && branch !== defaultBranch) {
    const key = `${branch}\n${head}`;
    if (basedOffSeen?.key !== key) basedOffSeen = { key, from: await basedOff(git, branch) };
    madeFrom = basedOffSeen.from;
  }
  // An upstream named apart from the branch, such as fork/other for feat, has no copy among the remotes' listed refs
  // for it. One named <remote>/<branch> is one of them already; one with no `/` names a local branch, not a remote's ref.
  const ownUpstream = upstream.includes("/") && upstream.slice(upstream.indexOf("/") + 1) !== branch;
  // Named once the scan has run every git call, so a poll during the scan reads what the last one named, and a scan
  // that fails leaves it so.
  watched = {
    paths: [
      ...GIT_DIR_FILES.map((f) => `${gitDir}/${f}`),
      ...COMMON_DIR_FILES.map((f) => `${commonDir}/${f}`),
      ...(named ? [`${commonDir}/refs/heads/${branch}`] : []),
      ...(ownUpstream ? [`${commonDir}/refs/remotes/${upstream}`] : []),
      ...tried,
    ],
    remotes: `${commonDir}/refs/remotes`,
    branch: named ? branch : "",
  };
  return {
    root,
    cwd,
    top,
    web,
    base: web ? track.slice(remote.length + 1) : "",
    branch,
    defaultBranch,
    basedOff: madeFrom,
    // A linked worktree keeps its own git dir apart from the repository's.
    worktree: commonDir !== gitDir ? (top.split("/").pop() ?? "") : "",
    ahead,
    behind,
    vsDefault: !track,
    added,
    deleted,
    changed,
    conflict,
  };
}

// Ported from statusline.zsh's sl_input_pr: the branch's pull request, null when it has none or gh fails.
async function fetchPr($: EngineInterface): Promise<StatusPr | null> {
  try {
    const fields = "number,url,isDraft,mergeable,reviewDecision,statusCheckRollup,comments,state";
    const { exitCode, stdout, stderr } = await $.process.run(["gh", "pr", "view", "--json", fields], { timeoutMs: 15_000 });
    if (exitCode !== 0) {
      trace($, `gh exit ${exitCode}: ${stderr.trim().slice(0, 120)}`);
      return null;
    }
    const pr: GhPr | null = JSON.parse(stdout);
    if (typeof pr?.number !== "number") return null;
    const checks = { pending: 0, failure: 0, success: 0 };
    for (const c of pr.statusCheckRollup ?? []) {
      // A check run has a status and a conclusion; a commit status only a state, which zsh counted as pending.
      const result = c.conclusion || c.state;
      if (c.status ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED") checks.pending++;
      else if (result === "SUCCESS") checks.success++;
      else if (result === "FAILURE" || result === "ERROR") checks.failure++;
    }
    const url = typeof pr.url === "string" ? pr.url : "";
    // A check run links its details, a commit status its target.
    const failed = (pr.statusCheckRollup ?? []).filter((c) => ["FAILURE", "ERROR"].includes(c.conclusion || c.state || ""));
    return {
      number: pr.number,
      url,
      failedUrls: failed.map((c) => c.detailsUrl || c.targetUrl || ""),
      state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft === true ? "draft" : "open",
      conflicting: pr.mergeable === "CONFLICTING",
      review: pr.reviewDecision ?? "",
      comments: pr.comments?.length ?? 0,
      checks,
    };
  } catch (err) {
    trace($, `fetchPr threw: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

// The branch the reflog says this one was made from: its creation entry, or for `checkout -b` (created
// from HEAD) the first checkout onto it, under its old name when it was renamed.
async function basedOff(git: (...args: string[]) => Promise<string>, branch: string): Promise<string> {
  const log = (await git("reflog", "show", branch, "--format=%gs")).split("\n");
  const created = log.at(-1) ?? "";
  const from = /Created from refs\/heads\/(.*)/.exec(created);
  if (from) return from[1] ?? "";
  if (!created.includes("Created from HEAD")) return /checkout: moving from (.*) to /.exec(created)?.[1] ?? "";
  const name = log.map((l) => /renamed refs\/heads\/(.*) to /i.exec(l)?.[1]).find(Boolean) ?? branch;
  const moves = (await git("reflog", "--format=%gs"))
    .split("\n")
    .map((l) => /^checkout: moving from (.*) to (.*)$/.exec(l))
    .filter((m) => m?.[2] === name);
  return moves.at(-1)?.[1] ?? "";
}

// The longest model-id prefix the table has; fast mode on Opus 5.5, 5 and 4.8 is published at twice the rate.
// `prompt` picks the tier, the whole request's when only part of it is priced.
function requestCost(
  model: string,
  speed: unknown,
  c: { inp: number; out: number; read: number; w5: number; w1: number },
  prompt = c.inp + c.read + c.w5 + c.w1,
): number | undefined {
  const key = Object.keys(prices ?? {})
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  const price = key === undefined ? undefined : prices?.[key];
  if (!price) return undefined;
  const rate = price.over && prompt > price.over.above ? price.over.rate : price;
  const fast = speed === "fast" && (model.startsWith("claude-opus-5") || model.startsWith("claude-opus-4-8")) ? 2 : 1;
  return (fast * (c.inp * rate.i + c.out * rate.o + c.w5 * rate.w5 + c.w1 * rate.w1 + c.read * rate.r)) / 1_000_000;
}

// Two bars stacked in one row, depleting right to left as statusline.zsh's bars did: every cell is ▀,
// its glyph colour the top half (the window's time left), its background the bottom half (its usage left).
// A half past its bar's end is dim, so both bars show where 100% is.
function classicCells(Text: Ui["Text"], limit: (typeof LIMITS)[number], found: StatusLimit, timeLeft: number) {
  const n = barCells[limit.badge];
  const usageLeft = cells(100 - found.percentUsed, n);
  const { from, to } = stops(`limit.${limit.badge}`);
  const empty = color("empty");
  const parts = [];
  for (let i = 0; i < n; i++) {
    const lit = lerp(from, to, i, n);
    parts.push(
      Text({
        color: hex(i < timeLeft ? lit : empty),
        backgroundColor: hex(i < usageLeft ? lit : empty),
        children: "▀",
      }),
    );
  }
  return parts;
}

// Two lanes: the top one the token lane, lit to the usage left; the bottom one the time lane, lit to the par left, what
// the target leaves of the allowance at the reading. The pace colours the cells the usage is ahead of or behind par,
// counted from the unrounded reading, not from the two rounded lanes, which can round the difference away; at most the
// whole token lane, its last cells. Over pace any spend ahead impacts a whole cell, amber turning red toward the lane's
// end. Under pace only a whole cell left unspent is spare, in the spending-welcome colour. With more cells impacted
// than the token lane has lit, the time lane draws deep red.
// Without a pace both lanes are dim, the bottom one classic's time left.
function lanesCells(Text: Ui["Text"], limit: (typeof LIMITS)[number], found: StatusLimit, timeLeft: number, pace: { par: number } | undefined) {
  const n = barCells[limit.badge];
  const usageLeft = cells(100 - found.percentUsed, n);
  const parLeft = pace ? cells(100 * (1 - pace.par), n) : timeLeft;
  const ahead = pace ? ((found.percentUsed - 100 * pace.par) * n) / 100 : 0;
  const moved = ahead > 0 ? wholeCellsAhead(ahead) : Math.floor(-ahead);
  const paced = Math.min(usageLeft, moved);
  // More impacted than the token lane holds, a token lane rounded down to none included, would leave the overspend
  // unshown, so the time lane takes the warning.
  const severe = ahead > 0 && moved > usageLeft;
  const { from, to } = stops(`limit.${limit.badge}`);
  const empty = color("empty");
  const parts = [];
  for (let i = 0; i < n; i++) {
    const lit = pace ? lerp(from, to, i, n) : color("pace.none");
    const token = i >= usageLeft ? empty : i < usageLeft - paced ? lit : ahead > 0 ? overPace(i - (usageLeft - paced), paced) : color("pace.spare");
    const time = i >= parLeft ? empty : severe ? color("pace.severe") : lit;
    parts.push(Text({ color: hex(token), backgroundColor: hex(time), children: "▀" }));
  }
  return parts;
}

// One full-height lane of the usage left, with a notch on the left edge of the cell after the par left, what the target
// leaves of the allowance at the reading, both rounded to the nearest cell; a par left that fills the lane puts the notch after its last cell. Lit cells past the notch are
// allowance the pace leaves unused, in slate; empty ones before it are spent ahead of pace, amber beside the notch
// turning red away from it. Without a pace the usage is dim and there is no notch.
function notchCells(Text: Ui["Text"], limit: (typeof LIMITS)[number], found: StatusLimit, pace: { par: number } | undefined) {
  const n = barCells[limit.badge];
  const usageLeft = Math.round(((100 - found.percentUsed) * n) / 100);
  const notch = pace ? Math.min(n, Math.round((1 - pace.par) * n)) : undefined;
  const { from, to } = stops(`limit.${limit.badge}`);
  const empty = color("empty");
  const mark = (rgb: RGB) => Text({ color: hex(color("pace.par")), backgroundColor: hex(rgb), children: "▏" });
  const parts = [];
  for (let i = 0; i < n; i++) {
    const lit = notch === undefined ? color("pace.none") : i < notch ? lerp(from, to, i, n) : color("pace.under");
    const fill = i < usageLeft ? lit : notch !== undefined && i < notch ? overPace(notch - 1 - i, n) : empty;
    parts.push(i === notch ? mark(fill) : Text({ color: hex(fill), backgroundColor: hex(fill), children: " " }));
  }
  if (notch === n) parts.push(mark(empty));
  return parts;
}

// The gauge: the pace, half the length, rounded down, on each side of a centre pipe. Under pace the left side fills
// outward from the pipe by the share of the target that goes unused, 1 - r; over pace the right side by the share of
// the window still to go when the limit runs out, 1 - 1/r, from amber at the pipe to red at the far end, so a worse
// pace reads redder. Each side fills in half cells. Without a pace every cell is blank and the pipe dim.
function gaugeCells(Text: Ui["Text"], length: number, pace: { r: number } | undefined) {
  const side = Math.floor(length / 2);
  const under = pace !== undefined && pace.r < 1;
  const halves = pace === undefined ? 0 : Math.round((under ? 1 - pace.r : 1 - 1 / pace.r) * 2 * side);
  const empty = hex(color("empty"));
  // The j-th cell out from the pipe, `filled` halves out: whole, its half on the pipe's side, or blank.
  const cell = (filled: number, j: number, rgb: RGB, half: string) => {
    const glyph = filled >= 2 * j + 2 ? "█" : filled === 2 * j + 1 ? half : " ";
    return Text({ color: glyph === " " ? empty : hex(rgb), backgroundColor: empty, children: glyph });
  };
  const out = [...Array(side).keys()];
  return [
    ...[...out].reverse().map((j) => cell(under ? halves : 0, j, color("pace.under"), "▐")),
    Text({ color: hex(color(pace ? "pace.par" : "pace.none")), backgroundColor: empty, children: "│" }),
    ...out.map((j) => cell(under ? 0 : halves, j, overPace(j, side), "▌")),
  ];
}

// The over-pace colour of the j-th of n cells: amber at the first, turning red toward the last. The gauge counts out
// from its pipe, the notch style back from its notch, and lanes along the impacted cells toward the token lane's end.
function overPace(j: number, n: number): RGB {
  const { from, to } = stops("pace.over");
  return lerp(from, to, j, n);
}

// Σ what the main session cost and AGENT_MARK what its subagents did, each a chip; hovered, the explanation line shows
// the tokens behind it. Merged, the Σ chip holds both and the subagents' chip is left out.
function tokenParts(Box: Ui["Box"], Text: Ui["Text"], t: StatusTokens, merged: boolean) {
  const { agents } = t;
  const { all, spend } = costsOf(t, merged);
  const parts = [chipParts(Box, Text, { key: "tokens", mark: "Σ", value: dollars(spend), ...stops("costs") })];
  if (agents.count && !all) {
    parts.push(chipParts(Box, Text, { key: "agents", mark: AGENT_MARK, value: dollars(agents), ...stops("agents") }));
  }
  return parts;
}

// The Σ chip's spend: the main session's, or merged once a subagent has run (`all`), its subagents' added to it.
function costsOf(t: StatusTokens, merged: boolean): { all: boolean; spend: StatusSpend } {
  const { main, agents } = t;
  const all = merged && agents.count > 0;
  return { all, spend: all ? { ...main, tokens: main.tokens + agents.tokens, usd: main.usd + agents.usd, unpriced: main.unpriced + agents.unpriced, after: main.after + agents.after } : main };
}

type Chip = { key: "turns" | "agent_turns" | "tokens" | "agents" | "cache"; mark: string; value: string; from: RGB; to: RGB };

// Two tags side by side, as a limit's badge sits against its bar: the mark on the darker stop in its contrast colour,
// then the value, a space each side, in a gradient from the lighter stop to the darker.
function chipParts(Box: Ui["Box"], Text: Ui["Text"], c: Chip) {
  const children = [
    Text({ color: hex(contrast(c.to)), backgroundColor: hex(c.to), children: ` ${c.mark} ` }),
    // The grey says hovering shows more: every chip has an explanation, which only the explanation line can show.
    run(Box, Text, ` ${c.value} `, (i, n) => lerp(c.from, c.to, i, n), undefined, explainRow ? color("empty") : undefined),
  ];
  return Box({ key: c.key, flexDirection: "row", hover: { scope: explainScope(c.key) }, children });
}

// statusline.zsh's REPO row: each segment a gradient one palette stop wide, starting at blue and stepping on per segment
// drawn. By default the PR's parts sit where zsh put them: number, draft, review and comments after the worktree,
// checks after the conflict; the layout moves them, into any row.
// Links: the folders open the folder on disk (the project's, the shell's), the branch and the worktree the checkout's,
// the PR its page; a click opens them as the terminal opens a link, in the default app.
function gitParts({ Box, Text, Link }: Ui, g: StatusGit, pr: StatusPr | null | undefined): (tag: GitTag) => Parts {
  const mark = g.vsDefault ? "?" : "";
  const c = pr?.checks;
  // A merged or closed pull request keeps only its number: its review, comments, conflict and checks no longer matter.
  const live = pr?.state === "open" || pr?.state === "draft";
  const folder = (path: string) => (path ? `file://${encodeURI(path)}` : undefined);
  const name = (path: string) => path.split("/").pop() || "~";
  const segments: Record<GitTag, (string | Piece[])[]> = {
    // The project root (where the session started, unless /cd moved it), then the shell's folder when it is elsewhere.
    folders: [[{ text: name(g.root), href: folder(g.root) }, ...(g.cwd === g.root ? [] : [{ text: " › " }, { text: name(g.cwd), href: folder(g.cwd) }])]],
    branch: [
      [
        {
          text: !g.branch
            ? ""
            : g.branch === g.defaultBranch
              ? g.branch
              : g.basedOff && g.basedOff !== g.defaultBranch && g.basedOff !== g.branch
                ? `⎇ ${g.basedOff} ⎇ ${g.branch}`
                : `⎇ ${g.branch}`,
          href: folder(g.top),
        },
      ],
    ],
    // Hidden when the branch already names it.
    worktree: [[{ text: g.worktree && !g.branch.includes(g.worktree) ? `⎇ ${g.worktree}` : "", href: folder(g.top) }]],
    // The number, and the draft mark beside it while the PR is one.
    pr: [[{ text: pr ? `PR #${pr.number}` : "", href: pr?.url || undefined, color: pr ? color(`pr.${pr.state}`) : undefined }], pr?.state === "draft" ? ` ${DRAFT_MARK}` : ""],
    review: [live ? (REVIEW_MARKS[pr?.review ?? ""] ?? "") : ""],
    comments: [pr && live && pr.comments > 0 ? ` ${COMMENT_MARK} ${pr.comments}` : ""],
    // Behind links the remote branch's history, newest first, where the commits not pulled yet sit on top. Ahead
    // links nothing: those commits exist only here.
    sync: [
      [
        { text: g.ahead > 0 ? `↑${g.ahead}${mark}` : "" },
        { text: g.ahead > 0 && g.behind > 0 ? " " : "" },
        { text: g.behind > 0 ? `↓${g.behind}${mark}` : "", href: g.web ? `${g.web}/commits/${encodeURI(g.base)}` : undefined },
      ],
    ],
    conflict: [g.conflict || (live && pr?.conflicting) ? ` ${WARN_MARK}` : ""],
    // Running and passed as counts, linking the PR's checks tab; each failure a cross of its own, linking its check.
    checks: [
      (() => {
        if (!c || !pr || !live) return [];
        const tab = pr.url ? `${pr.url}/checks` : undefined;
        const groups: Piece[][] = [
          c.pending > 0 ? [{ text: `${OCT_DOT}${c.pending}`, href: tab }] : [],
          pr.failedUrls.map((url) => ({ text: OCT_X, href: url || tab, color: color("pr.failed") })),
          c.success > 0 ? [{ text: `${OCT_CHECK}${c.success}`, href: tab }] : [],
        ].filter((g) => g.length > 0);
        return groups.flatMap((g, k): Piece[] => (k > 0 ? [{ text: " " }, ...g] : g));
      })(),
    ],
    changes: [(g.added > 0 ? ` +${g.added}` : "") + (g.deleted > 0 ? ` -${g.deleted}` : "") + (g.changed > 0 ? ` ~${g.changed}` : "")],
  };
  // Asked tag by tag in the row's order, so the palette steps on per part the row draws.
  let drawn = 0;
  return (tag) =>
    segments[tag]
      .map((t): Piece[] => (typeof t === "string" ? [{ text: t.trimStart() }] : t))
      .filter((pieces) => pieces.some((p) => p.text !== ""))
      .map((pieces) => {
        const i = drawn++;
        return linkRun(Box, Text, Link, pieces, (j, n) => (gradients ? lerp(stop(i + 1), stop(i + 2), j, n) : stop(i + 1)));
      });
}

type Piece = { text: string; href?: string; color?: RGB };

// A remote's web address: git@host:o/r.git, ssh://git@host/o/r.git and https://host/o/r.git all give https://host/o/r;
// a local path gives "".
function webUrl(remote: string): string {
  const m = remote.trim().match(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/);
  return m ? `https://${m[1]}/${m[2]}` : "";
}

// run's gradient across pieces, a piece with an href drawn as a link: one Text per glyph either way.
function linkRun(Box: Ui["Box"], Text: Ui["Text"], Link: Ui["Link"], pieces: Piece[], colorAt: (i: number, n: number) => RGB) {
  const n = [...pieces.map((p) => p.text).join("")].length;
  let at = 0;
  return Box({
    flexDirection: "row",
    // An empty piece draws nothing: a Link with no text the terminal draws as its address.
    children: pieces.filter((p) => p.text !== "").map((p) => {
      const glyphs = [...p.text].map((ch) => Text({ color: hex(p.color ?? colorAt(at, n)), children: (at++, ch) }));
      return p.href ? Link({ href: p.href, children: glyphs }) : Box({ flexDirection: "row", children: glyphs });
    }),
  });
}

// PROMPT_MARK the prompts sent / the model requests made for them, the main session's, or merged, every subagent's too;
// hovered while merged, the explanation line adds how many subagents ran and their requests.
function turnParts(Box: Ui["Box"], Text: Ui["Text"], turns: number, s: Snapshot) {
  return chipParts(Box, Text, { key: "turns", mark: PROMPT_MARK, value: turnsOf(turns, s), ...stops("turns") });
}

// The turns tag's value: the prompts / the main session's requests, or merged, every subagent's added to them. The
// requests come with the token scan, so until it has run the prompts stand alone.
function turnsOf(turns: number, s: Snapshot): string {
  return s.tokens ? `${turns} / ${s.tokens.main.requests + (mergeTurns ? (s.turnAgents?.requests ?? 0) : 0)}` : String(turns);
}

// The turns explanation as its tiers, full first: the prompts alone before the token scan, then the requests made for them.
function turnsWords(turns: number, s: Snapshot): string[] {
  const value = turnsOf(turns, s);
  if (!s.tokens) return tiers(`Prompts sent: ${value}.`, `Prompts sent: ${value}.`, `Prompts: ${value}`, value);
  if (!mergeTurns) return tiers(`Prompts sent / the main session's requests for them: ${value}.`, `Prompts / requests: ${value}.`, `Prompts / requests: ${value}`, value);
  // Merged, the agent_turns tag draws nothing, so its tiers end these: its full and shorter tiers whole, so both
  // explanations read alike there, and its values-only tier after the short and values-only ones.
  const agents = agentTurnsOf(s);
  const [full = "", shorter = "", , values = ""] = agents ? agentTurnsWords(agents) : [];
  return tiers(
    `Prompts sent / the requests of the main session and its subagents for them: ${value}.${full && ` ${full}`}`,
    `Prompts / requests with subagents: ${value}.${shorter && ` ${shorter}`}`,
    `Prompts / requests: ${value}${values && `, ${values}`}`,
    `${value}${values && ` ${values}`}`,
  );
}

// The agent_turns explanation as its tiers, full first, from agentTurnsOf's count and requests.
const agentTurnsWords = (agents: string) => tiers(`Subagents run / their requests: ${AGENT_MARK} ${agents}.`, `Subagents / requests: ${AGENT_MARK} ${agents}.`, `Subagents / requests: ${AGENT_MARK} ${agents}`, `${AGENT_MARK} ${agents}`);

// How many subagents ran / the requests they made, finished ones included; none before one has run.
const agentTurnsOf = (s: Snapshot) => (s.turnAgents?.count ? `${s.turnAgents.count} / ${s.turnAgents.requests}` : undefined);

// Warm: the time left before the cache expires and what the next prompt's cached prefix costs read; hovered, the
// explanation line adds what it costs once cold. Cold: the cost of writing it again. Each request that hits the cache
// restarts its TTL.
// The mark is a moon with a quarter of its fill gone for each quarter of the TTL that has passed, and empty once cold.
function cacheParts(Box: Ui["Box"], Text: Ui["Text"], c: StatusCache, now: number, sent: number | undefined) {
  const left = cacheLeft(c, sent, now);
  const mark = MOON[left > 0 ? Math.min(Math.ceil((left * 4) / c.ttl), 4) : 0] ?? "●";
  return left > 0
    ? chipParts(Box, Text, { key: "cache", mark, value: `${warmFor(c, left)} ${usd(c.read)}`, ...stops("cache.warm") })
    : chipParts(Box, Text, { key: "cache", mark, value: `cold ${usd(c.write)}`, ...stops("cache.cold") });
}

// The requests a sparkline tag draws, one a cell: the newest, as many as its length option sets.
const drawnPoints = (h: StatusHits, tag: HitsTag) => h.points.slice(-barCells[sizedAs(tag)]);

// The rates a sparkline tag's drawn requests give: the badge's, the lowest with busts included, and the range its sparks
// scale over, from the lowest to the highest of 50% or over, absent while none is. A bust stays out of the range, so a 0%
// in view leaves near-perfect requests apart.
function hitsRange(points: StatusHits["points"]) {
  const rates = points.map(({ rate }) => rate);
  const sparks = rates.filter((rate) => rate >= 50);
  return { badge: Math.min(...rates), range: sparks.length > 0 ? { lo: Math.min(...sparks), hi: Math.max(...sparks) } : undefined };
}

// A sparkline tag: its mark and a space if it has one, the lowest rate drawn in a badge, as a limit's badge is drawn, so
// it reads as the tag's label and not a stray number, then a cell per request, the newest right and blank cells left of
// the oldest, then the bust count while there is one. A request of 50% or over rises through the eight glyphs from the
// range's lowest to its highest; under 50% it is a bust's full cell in red. The cells and the count are the value, on
// the grey while the explanation line can show what hovering it explains.
function hitsParts(Box: Ui["Box"], Text: Ui["Text"], h: StatusHits, tag: HitsTag) {
  const n = barCells[sizedAs(tag)];
  const points = drawnPoints(h, tag);
  const { badge, range } = hitsRange(points);
  const { colors, mark } = HITS_TAGS[tag];
  const backgroundColor = explainRow ? hex(color("empty")) : undefined;
  // The badge takes the tag's spark colour, so the merged tag's is the main tag's.
  const spark = color(`${colors}.spark`);
  // A subagent's request draws in the subagents' colours whichever tag draws it; the bust count in the tag's own.
  const cell = ({ rate, agent }: StatusHits["points"][number]) => {
    const set = agent ? "agent_hits" : colors;
    // range is defined whenever a rate of 50% or over is drawn; the check only narrows its type.
    return rate >= 50 && range !== undefined
      ? Text({ color: hex(color(`${set}.spark`)), backgroundColor, children: SPARKS[range.hi > range.lo ? Math.min(Math.floor(((rate - range.lo) * 8) / (range.hi - range.lo)), 7) : 7] })
      : Text({ color: hex(color(`${set}.bust`)), backgroundColor, children: "█" });
  };
  const children = [
    ...(mark ? [Text({ children: `${mark} ` })] : []),
    // Before the subagents' tag draws a request there is no rate to badge.
    ...(points.length > 0 ? [Text({ color: hex(contrast(spark)), backgroundColor: hex(spark), children: ` ${Math.floor(badge)} ` })] : []),
    ...Array.from({ length: n - points.length }, () => Text({ backgroundColor, children: " " })),
    ...points.map(cell),
    ...(h.busts.count > 0 ? [Text({ color: hex(color(`${colors}.bust`)), backgroundColor, children: ` ${h.busts.count}↯` })] : []),
  ];
  return Box({ key: tag, flexDirection: "row", hover: { scope: explainScope(tag) }, children });
}

// The time a warm cache has left, `left` seconds. The first second after a request has the whole TTL left, which reads
// 1h0m (5m on a short cache) before the next second reads 59m (4m): one second short of the TTL reads the same from the start.
function warmFor(c: StatusCache, left: number): string {
  return countdown(Math.min(left, c.ttl - 1));
}

// Seconds the cache has left. The TTL runs from the last request sent or answered, whichever is later; a send is known
// before its answer is.
function cacheLeft(c: StatusCache, sent: number | undefined, now: number): number {
  return Math.floor(Math.max(c.at, sent ?? 0) / 1000) + c.ttl - now;
}

function usd(n: number | undefined): string {
  return n === undefined ? "$?" : `$${n.toFixed(2)}`;
}

// A cost explanation as its tiers, full first, `who` naming whose spend it is and `shortWho` the same in a word. Before
// any interval is recorded: the spend's dollars and tokens. Once one is, `split`: the dollars at API prices split into
// the requests made while the plan covered them and those made after a window ran out, the full tier ending in `charged`.
function costWords(who: string, shortWho: string, s: StatusSpend, split: boolean, charged: string): string[] {
  const amount = dollars(s);
  const tokens = formatTokens(s.tokens);
  if (!split) return tiers(`${who}: ${amount} for ${tokens} tokens.`, `${shortWho}: ${amount} for ${tokens} tokens.`, `${shortWho}: ${amount}, ${tokens} tokens`, `${amount} · ${tokens}`);
  // In cents, so what is shown adds up: the after part rounds, and the plan part is the shown total less it.
  const cents = (n: number) => Math.round(Number(n.toFixed(2)) * 100);
  const afterCents = cents(s.after);
  const plan = dollars(s, (cents(s.usd) - afterCents) / 100);
  const after = dollars(s, afterCents / 100);
  const parts = `${amount} at API prices: ${plan} while the plan covered it, ${after} after a window ran out.`;
  return tiers(`${who}: ${tokens} tokens. ${parts}${charged}`, `${who}: ${parts}`, `${shortWho}: ${amount}, ${after} after a window ran out`, `${amount} · plan ${plan} · after ${after}`);
}

// The spend's dollars, or `amount` of them, a part of it: unpriced requests mark every figure with ~, and with nothing priced at all each reads $?.
function dollars(s: StatusSpend, amount = s.usd): string {
  if (s.unpriced > 0 && s.usd === 0) return "$?";
  return `${s.unpriced > 0 ? "~" : ""}$${amount.toFixed(2)}`;
}

// The handoff_file option as the folder up to its last /, "" without one, and its file-name pattern as a test: * any
// run of characters, ? exactly one, every other character itself. A value that is empty, ends in / or has a wildcard in
// its folder is the default.
function handoffFileOf(option: unknown): { folder: string; test: RegExp } {
  const given = typeof option === "string" ? option.trim() : "";
  const value = given === "" || given.endsWith("/") || /[*?]/.test(given.slice(0, given.lastIndexOf("/") + 1)) ? "HANDOFF-*.md" : given;
  const cut = value.lastIndexOf("/");
  // A pattern at the filesystem's root, such as /HANDOFF-*.md, has / for its folder.
  const folder = cut < 0 ? "" : value.slice(0, cut) || "/";
  const pattern = [...value.slice(cut + 1)].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/, "\\$&"))).join("");
  return { folder, test: new RegExp(`^${pattern}$`, "u") };
}

// A bar's length option in whole cells, at least 1; anything but a number is the default.
function lengthOf(option: unknown, fallback: number): number {
  return typeof option === "number" ? Math.max(1, Math.floor(option)) : fallback;
}

// The cells a spend ahead of its pace impacts: any positive `ahead`, in cells, rounded up. ε keeps an ahead that floating
// point puts a hair above a whole number, such as 2.0000000000000004, at that number.
function wholeCellsAhead(ahead: number): number {
  return Math.ceil(ahead - 1e-9);
}

// The whole cells a percentage covers, floored so a bar only reads full at 100%.
function cells(pct: number, n: number): number {
  return Math.min(Math.max(Math.floor((pct * n) / 100), 0), n);
}

// The context window drawn as the limits draw theirs, its meaning as statusline.zsh's: the top half is the smart zone
// left (the first `smart` tokens, where recall is precise), the bottom half the window left before auto-compaction;
// past it the bottom refills red, a full bar per 25% over. With no smart zone (`smart` 0) each cell is one full-height
// block of the window left, the glyph a moon filling across the whole window. Cells run red to green across the bar (zsh's _sl_gyr_ramp),
// and the badge is zsh's recall-zone glyph on the colour of the percentage used. Hovered, the explanation line shows the
// tokens left (zsh's ↻).
function contextParts(Box: Ui["Box"], Text: Ui["Text"], context: StatusUsage["context"], limit: number | undefined, smart: number) {
  if (context.tokens === undefined || context.window <= 0) return [];
  const n = barCells.context;
  const usable = usableOf(context, limit);
  const current = context.tokens;
  const remaining = usable - current;
  const pct = Math.min(Math.floor((current * 100) / usable), 150);
  const overflow = remaining < 0;
  const bottom = overflow ? Math.min(Math.floor(((pct - 100) * n) / 25), n) : cells(100 - pct, n);
  const top = smart > 0 ? cells(((smart - Math.min(current, smart)) * 100) / smart, n) : 0;
  const badgeBg = overflow ? color("context.over") : ramp(Math.min(pct, 100));
  const badge = ` ${contextIcon(current, usable, remaining, smart)} `;
  const empty = color("empty");
  const parts = [Text({ color: hex(contrast(badgeBg)), backgroundColor: hex(badgeBg), children: badge })];
  for (let i = 0; i < n; i++) {
    const lit = ramp(Math.trunc(((n - 1 - i) * 100) / n));
    const under = i < bottom ? (overflow ? color("context.over") : lit) : empty;
    parts.push(Text({ color: hex(smart <= 0 ? under : i < top ? lit : empty), backgroundColor: hex(under), children: "▀" }));
  }
  return [Box({ key: "context", flexDirection: "row", hover: { scope: explainScope("context") }, children: parts })];
}

// The tokens the context runs to: the auto-compaction limit the session reports, else the whole window.
function usableOf(context: StatusUsage["context"], limit: number | undefined): number {
  return limit && limit > 0 ? limit : context.window;
}

// Ported from statusline.zsh's sl_calc_context_icon: the glyph says the recall zone, not the fill. Up to `smart`
// tokens a diamond (◇ then ◆ past half), above it a moon filling from `smart` to the usable limit (○ ◔ ◑ ◕ ●),
// past the limit ⊙.
function contextIcon(current: number, usable: number, remaining: number, smart: number): string {
  if (remaining < 0) return "⊙";
  if (current <= smart) return current * 2 < smart ? "◇" : "◆";
  const span = usable - smart;
  if (span <= 0) return "●";
  return MOON[Math.min(Math.floor(((current - smart) * 5) / span), 4)] ?? "●";
}

// One Text per character, so a gradient can colour each glyph (zsh's _sl_apply_fg).
function run(
  Box: Ui["Box"],
  Text: Ui["Text"],
  text: string,
  colorAt: (i: number, n: number) => RGB,
  bold?: boolean,
  background?: RGB,
) {
  const chars = [...text];
  const backgroundColor = background && hex(background);
  return Box({
    flexDirection: "row",
    children: chars.map((ch, i) => Text({ color: hex(colorAt(i, chars.length)), backgroundColor, bold, children: ch })),
  });
}

// Mirrors _sl_interp_rgb: integer-truncated linear interpolation between two stops.
function lerp(a: RGB, b: RGB, i: number, n: number): RGB {
  if (n <= 1) return a;
  const pct = Math.trunc((i * 100) / (n - 1));
  const mix = (from: number, to: number) => from + Math.trunc(((to - from) * pct) / 100);
  return [mix(a[0], b[0]), mix(a[1], b[1]), mix(a[2], b[2])];
}

// A gradient sliding along the text: each glyph's place, shifted by the phase, folded into a there-and-back sweep so the loop has no seam.
function sweep(a: RGB, b: RGB, i: number, n: number, phase: number): RGB {
  const t = (i / n + phase) % 1;
  return lerp(a, b, Math.round((t < 0.5 ? t * 2 : 2 - t * 2) * 100), 101);
}

// Mirrors _sl_gyr_ramp: low to mid at 50%, then to high, on a whole percentage. Without gradients the nearest of the three.
function ramp(pct: number): RGB {
  const [low, mid, high] = [color("context.low"), color("context.mid"), color("context.high")];
  if (!gradients) return pct < 25 ? low : pct < 75 ? mid : high;
  return pct <= 50 ? lerp(low, mid, pct * 2, 101) : lerp(mid, high, (pct - 50) * 2, 101);
}

// Mirrors calc_badge_fg in _sl_color_bar_badge: black text on light badges, white on dark.
function contrast(bg: RGB): RGB {
  const lum = Math.trunc((299 * bg[0] + 587 * bg[1] + 114 * bg[2]) / 1000);
  return lum > 128 ? [0, 0, 0] : [255, 255, 255];
}

function hex(c: RGB): string {
  return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
}

function countdown(left: number): string {
  const days = Math.floor(left / 86_400);
  const hrs = Math.floor((left % 86_400) / 3_600);
  const mins = Math.floor((left % 3_600) / 60);
  if (days > 0) return `${days}d${hrs}h`;
  if (hrs > 0) return `${hrs}h${mins}m`;
  return `${mins}m`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// A reset by its local clock time, rounded to the nearest minute first so 14:59:59 reads 3 PM and 23:59:40 the next
// day's 12 AM: `3 PM` on today's date, else the weekday before it, and `next` before today's own weekday, which then
// is a week out. Local Date methods, not Intl, which the hooks' host may lack.
function resetClock(resetMs: number, nowMs: number): string {
  const at = new Date(Math.round(resetMs / 60_000) * 60_000);
  const today = new Date(nowMs);
  const day = sameLocalDay(at, today) ? "" : `${at.getDay() === today.getDay() ? "next " : ""}${WEEKDAYS[at.getDay()]} `;
  return `${day}${clockOf(at)}`;
}

const sameLocalDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

// The hour and minutes of a time on a 12-hour clock: `3 PM`, `3:30 PM`.
function clockOf(at: Date): string {
  const mins = at.getMinutes();
  return `${at.getHours() % 12 || 12}${mins > 0 ? `:${String(mins).padStart(2, "0")}` : ""} ${at.getHours() < 12 ? "AM" : "PM"}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A reset by its date and local clock time, `Nov 17 4 PM`, rounded to the minute as resetClock rounds it; the clock alone,
// `4 PM`, when it falls on today's date.
function dateClock(resetMs: number, nowMs: number): string {
  const at = new Date(Math.round(resetMs / 60_000) * 60_000);
  if (sameLocalDay(at, new Date(nowMs))) return clockOf(at);
  return `${MONTHS[at.getMonth()]} ${at.getDate()} ${clockOf(at)}`;
}

function formatTokens(n: number): string {
  const sign = n < 0 ? "-" : "";
  const t = Math.abs(n);
  if (t >= 1_000_000) {
    const scaled = Math.floor(t / 10_000);
    return `${sign}${Math.floor(scaled / 100)}.${String(scaled % 100).padStart(2, "0")}M`;
  }
  if (t >= 1_000) {
    const scaled = Math.floor(t / 100);
    return `${sign}${Math.floor(scaled / 10)}.${scaled % 10}K`;
  }
  return `${sign}${t}`;
}

// The minor version is optional (claude-fable-5) and at most two digits, so a date suffix
// (claude-opus-4-20250514) is not read as one.
function formatModel(id: string): string {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id);
  if (!m) return id;
  const [, family = "", major = "", minor] = m;
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`;
}

// Matches the family anywhere in the name, so an ID, a display name or an alias all find it;
// an unknown family sweeps cyan to purple.
function modelStyle(model: string): ModelStyle {
  const style = Object.entries(modelStyles()).find(([family]) => model.toLowerCase().includes(family))?.[1];
  return style ?? { from: stop(0), to: gradients ? stop(2) : stop(0) };
}
