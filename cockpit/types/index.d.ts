export type StatusLimit = { kind: string; percentUsed: number; resetsAt?: string };

export type StatusUsage = {
  context: { tokens?: number; window: number };
  rateLimits: StatusLimit[];
};

// Tokens are all four usage counts summed; `requests` counts model requests, `unpriced` those no price matched. `usd` is the
// total; `after` is the part of it that requests made inside an interval in which a limit window read 100% cost.
export type StatusSpend = { tokens: number; usd: number; requests: number; unpriced: number; after: number };

// The main conversation's prompt cache as its last request left it: when (ms), how long it lives (s), and what the
// next prompt's cached prefix costs read while warm and written again once cold (USD; undefined when unpriced).
// `prompt` is that last request's prompt in tokens, `base` the session's first: what a fresh session starts near.
export type StatusCache = { at: number; ttl: number; read?: number; write?: number; prompt: number; base: number };

// A conversation's newest requests by time, each when it was made (ms), its hit rate in percent and `agent` on a subagent's;
// and the busts it counted over the whole session: their number, the latest's time (ms) and what their cache writes cost
// (USD; undefined once one is unpriced).
export type StatusHits = { points: { at: number; rate: number; agent?: true }[]; busts: { count: number; at?: number; usd?: number } };

// `hits` holds the main conversation's newest requests, as many as the cache_hits tag draws, or merged, as many as
// merged_cache_hits_length sets, whichever more. `bySubagent` holds each subagent's, by its agentId, its newest requests
// as many as the agent_cache_hits tag draws, or merged, as many as merged_cache_hits_length sets, whichever more.
export type StatusTokens = { main: StatusSpend; agents: StatusSpend & { count: number }; cache?: StatusCache; hits?: StatusHits; bySubagent?: Record<string, StatusHits> };

// `defaultBranch` is "" when origin names none; ahead/behind count against the default branch when `vsDefault`.
// added/deleted are lines, changed is files, as `git diff --numstat HEAD` counts them.
// `root`, `cwd` and `top` are folders on disk: the project's, the shell's and the checkout's (the worktree's when linked).
export type StatusGit = {
  root: string;
  cwd: string;
  top: string;
  // The tracked remote's web address and the branch it tracks there; both "" when no remote has the branch.
  web: string;
  base: string;
  branch: string;
  defaultBranch: string;
  basedOff: string;
  worktree: string;
  ahead: number;
  behind: number;
  vsDefault: boolean;
  added: number;
  deleted: number;
  changed: number;
  conflict: boolean;
};

// The branch's pull request as `gh pr view` reports it; `review` is GitHub's reviewDecision ("" for none).
export type StatusPr = {
  number: number;
  url: string;
  // Each failed check's page, in GitHub's order; "" for one that gave no page.
  failedUrls: string[];
  // GitHub's state, with an open pull request split by isDraft. Only an open or draft one shows its glyphs.
  state: "open" | "draft" | "merged" | "closed";
  conflicting: boolean;
  review: string;
  comments: number;
  checks: { pending: number; failure: number; success: number };
};

// The usage endpoint's extra_usage as the latest lookup read it, at `at` (ms). `spent` and `cap` are in minor units, `decimals`
// places from the whole; `reason` is disabled_reason, null when none.
export type StatusCredits = { at: number; enabled: boolean; spent: number; cap: number; decimals: number; currency: string; capReached: boolean; reason: string | null };

declare module "claude-code" {
  interface PluginState {
    cockpit: {
      usage: StatusUsage;
      // k, the 7d percent that 1% of the 5h costs, once measured, and the first reading of the current 5h window it is
      // measured from: each reset time (ms) and each percent used.
      paceK: { k?: number; base?: { reset5h: number; reset7d: number; p5: number; p7: number } };
      model: string;
      tokens: StatusTokens;
      git: StatusGit;
      pr: StatusPr | null;
      turns: number;
      compactAt: number;
      sent: number;
      // When each offer under the prompt was dismissed (ms).
      dismissed: { fresh?: number; compact?: number };
      // Limits a session of this account was refused on: the window's kind, and when it resets (ms).
      rejected: Record<string, number>;
      // The handoff file written since this session started: its absolute path, size and when it was written (ms).
      handoff: { path: string; bytes: number; at: number } | null;
      tick: number;
      // TEMPORARY: the PR fetch trace, read by the debug mod's /debug:pr-trace pane.
      prTrace: string[];
      // Why the handoff did or did not run while its window was open, newest last; read by the debug mod's /debug:handoff-trace pane.
      handoffTrace: string[];
      // A random id of the latest copy of the module loaded: an older copy's tick stops once it reads another's.
      load: number;
      // When the person last prompted, and when the mod last ran a handoff and a compaction (ms): they outlive a reload of the module.
      // `wrote` is the file the automatic handoff wrote, deleted at the person's next prompt: "" and 0 until a listing finds it.
      stretch: { promptAt: number; handoffAt: number; compactedAt: number; wrote?: { path: string; at: number } };
      // The latest usage lookup's extra_usage, and the billing day: the day of the month, in UTC, of the account's subscription start.
      credits: StatusCredits;
      billing: number;
      // The amount spent (minor units) that the session's first successful lookup reported: the credits charged since are measured from it.
      creditsBase: { spent: number };
      // The usage lookup's pacing, kept so a reload of the module keeps it: the time (ms) before which no lookup runs, and the failures in a row so far.
      lookupPace: { notBefore: number; failures: number };
      // The intervals (ms) in which a 5h or 7d window read 100%, a refusal that has not reset counted: `to` is missing while one is open.
      usedUp: { from: number; to?: number }[];
      // When the mod first saw the session (ms).
      seenAt: number;
      // The newest refusal of each window kind in the sessions' transcripts: when it came (ms), and what its rate-limit info said of extra usage.
      refusals: Record<string, { at: number; overageStatus?: string; overageDisabledReason?: string }>;
      // When the latest main-session reply with usage arrived (ms).
      answeredAt: number;
      // When the request of that reply was sent (ms): a refusal counts against the reply only when it came after this (Q202 a).
      answeredSent: number;
      // The 7d percent of the reading that reply left, which coverOf asks whether it still read 100%.
      answeredSeven: number;
    };
  }
}
