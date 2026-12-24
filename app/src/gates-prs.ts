/**
 * Polls open PRs in `TommosCRM/gates` missing the owner's `APPROVED` review and builds the unified
 * "What waits for Yuri" snapshot (`GET /api/waiting`) across questions, task asks, gates PRs, and ship-now.
 */
import { hisWaitOf } from "../../daemon/asks.mjs";
import { theLineOf } from "../../daemon/questions.mjs";
import { hisAsks, hisWaits, type AskedQuestion, type FileQuestion, type Task, type Words } from "./plan";
import type { FactRow } from "./db";

export const GATES_REPO = "TommosCRM/gates";
export const GATES_POLL_MS = 120_000;
export const STALL_MS = 2 * 3600_000;
export const DEFAULT_APPROVER_LOGINS = ["YuriKovalov22", "yurikovalov"] as const;

export type GatesReviewRaw = {
  author?: { login?: string | null } | null;
  state?: string | null;
  submittedAt?: string | null;
};

export type GatesPrRaw = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt?: string;
  author?: { login?: string | null } | null;
  isDraft?: boolean;
  headRefOid?: string | null;
  reviews?: GatesReviewRaw[];
  latestReviews?: GatesReviewRaw[];
};

export type GatesPrRow = {
  pr_number: number;
  repo: string;
  title: string;
  url: string;
  author: string;
  head_sha: string;
  created_at: string;
  updated_at: string;
  is_draft: number;
  approved_by_owner: number;
  state: "open" | "resolved";
  pushed_cycle_key: string | null;
  first_seen_at: number;
  last_seen_at: number;
  resolved_at: number | null;
};

export type GatesPrView = {
  number: number;
  repo: string;
  title: string;
  url: string;
  author: string;
  headSha: string;
  createdAt: string;
  updatedAt: string;
};

export type ShipNowItemSummary = {
  id: string;
  at: string;
  repo: string;
  pr: number;
  sha: string;
  title: string;
  reason: string;
  kind: "ship_now" | "key_proof";
};

export type WaitingItemKind = "question" | "ask" | "gates_pr" | "ship_now";

export type WaitingItem = {
  id: string;
  kind: WaitingItemKind;
  status: "waiting";
  title: string;
  summary?: string;
  taskId?: string;
  repo?: string;
  number?: number;
  author?: string;
  url: string;
  since: string;
  createdAt: string;
  ageMs: number;
  stalled: boolean;
};

export type WaitingResponse = {
  ok: true;
  generatedAt: string;
  stalledAfterMs: number;
  total: number;
  stalledCount: number;
  gatesPrsStatus: {
    status: "fresh" | "stale" | "unread";
    observedAt: string | null;
    error: string | null;
  };
  items: WaitingItem[];
};

/** Resolves approver GitHub login(s) from explicit config / `MEANDER_APPROVER_LOGIN` or defaults. */
export function parseApproverLogins(spec?: string): string[] {
  const raw = (spec ?? "").trim();
  if (!raw) return DEFAULT_APPROVER_LOGINS.map((s) => s.toLowerCase());
  const parsed = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return parsed.length ? parsed : DEFAULT_APPROVER_LOGINS.map((s) => s.toLowerCase());
}

/**
 * Checks whether the owner's latest decisive review state on a PR is `APPROVED`.
 * Uses `latestReviews` when populated (GitHub's authoritative latest-per-author list),
 * falling back to `reviews` sorted by `submittedAt` (ignoring non-decisive `COMMENTED` notes).
 */
export function isApprovedByOwner(pr: GatesPrRaw, approverLogins: readonly string[]): boolean {
  const allowed = new Set(approverLogins.map((s) => s.toLowerCase()));
  const matchesOwner = (r: GatesReviewRaw) => {
    const login = r.author?.login?.trim().toLowerCase();
    return Boolean(login && allowed.has(login));
  };

  if (Array.isArray(pr.latestReviews) && pr.latestReviews.length > 0) {
    return pr.latestReviews.some((r) => matchesOwner(r) && String(r.state || "").toUpperCase() === "APPROVED");
  }

  const ownReviews = (Array.isArray(pr.reviews) ? pr.reviews : []).filter(matchesOwner);
  if (!ownReviews.length) return false;

  const decisive = ownReviews.filter((r) => {
    const st = String(r.state || "").toUpperCase();
    return st === "APPROVED" || st === "CHANGES_REQUESTED" || st === "DISMISSED";
  });
  const pool = decisive.length ? decisive : ownReviews;
  const sorted = pool
    .map((r, idx) => ({ r, idx, ts: r.submittedAt ? Date.parse(r.submittedAt) : NaN }))
    .sort((a, b) => {
      const ta = Number.isFinite(a.ts) ? a.ts : 0;
      const tb = Number.isFinite(b.ts) ? b.ts : 0;
      return ta !== tb ? ta - tb : a.idx - b.idx;
    });
  return String(sorted.at(-1)?.r.state || "").toUpperCase() === "APPROVED";
}

/** Dedup key per open PR head (or opened timestamp if head SHA is absent). */
export function gatesCycleKey(pr: Pick<GatesPrRaw, "number" | "headRefOid" | "createdAt" | "updatedAt">): string {
  const marker = (pr.headRefOid || pr.createdAt || pr.updatedAt || "open").trim();
  return `${pr.number}:${marker}`;
}

export function gatesPrViewOf(row: GatesPrRow): GatesPrView {
  return {
    number: row.pr_number,
    repo: row.repo,
    title: row.title,
    url: row.url,
    author: row.author,
    headSha: row.head_sha,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Fetches open PRs from GitHub via `gh pr list` with a strict timeout. */
export async function fetchGatesPrsWithGh(repo = GATES_REPO, timeoutMs = 20_000): Promise<GatesPrRaw[]> {
  const fields = "number,title,url,createdAt,updatedAt,author,reviews,latestReviews,isDraft,headRefOid";
  const p = Bun.spawn(["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", "50", "--json", fields], {
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const killer = setTimeout(() => {
    timedOut = true;
    try { p.kill(); } catch {}
  }, timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(killer);
  if (timedOut) throw new Error(`gh pr list timeout after ${timeoutMs}ms`);
  if (code !== 0) throw new Error((err || `gh exit ${code}`).trim().slice(0, 160));
  const parsed = JSON.parse(out) as unknown;
  if (!Array.isArray(parsed)) throw new Error("gh pr list returned non-array JSON");
  return parsed.filter(
    (x): x is GatesPrRaw =>
      Boolean(x) &&
      typeof x === "object" &&
      Number.isInteger((x as GatesPrRaw).number) &&
      typeof (x as GatesPrRaw).title === "string" &&
      typeof (x as GatesPrRaw).url === "string" &&
      typeof (x as GatesPrRaw).createdAt === "string",
  );
}

function ageFromIso(iso: string, now: number): { since: string; ageMs: number } {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { since: new Date(now).toISOString(), ageMs: 0 };
  return { since: new Date(ms).toISOString(), ageMs: Math.max(0, now - ms) };
}

/** Builds the unified `GET /api/waiting` JSON payload across all waiting-for-Yuri sources. */
export function buildWaitingSnapshot(params: {
  tasks: Task[];
  words: Words;
  questions: AskedQuestion[];
  gatesPrs: GatesPrView[];
  shipNow: ShipNowItemSummary[];
  facts: FactRow[];
  taskCreatedAt: ReadonlyMap<string, string>;
  taskFirstSeenAt: ReadonlyMap<string, number>;
  origin: string;
  now: number;
}): WaitingResponse {
  const baseOrigin = params.origin.replace(/\/$/, "");
  const declined = new Set(params.words.declined);
  const items: WaitingItem[] = [];

  for (const q of params.questions) {
    const { since, ageMs } = ageFromIso(q.at, params.now);
    const line = theLineOf(q as unknown as FileQuestion);
    items.push({
      id: q.id,
      kind: "question",
      status: "waiting",
      title: q.title,
      summary: line,
      taskId: q.task,
      url: `${baseOrigin}/?q=${encodeURIComponent(q.id)}`,
      since,
      createdAt: since,
      ageMs,
      stalled: ageMs >= STALL_MS,
    });
  }

  for (const t of params.tasks) {
    if (t.status === "done" || declined.has(t.id)) continue;
    // Avoid double-counting when the task already has an active question card in questions.json.
    if (params.questions.some((q) => q.task === t.id)) continue;
    const prompts = [...hisAsks(t), ...hisWaits(t).map(hisWaitOf)].filter(Boolean);
    if (!prompts.length) continue;
    const rawIso = params.taskCreatedAt.get(t.id);
    const fallbackMs = params.taskFirstSeenAt.get(t.id) ?? params.now;
    const sinceIso = rawIso && Number.isFinite(Date.parse(rawIso)) ? rawIso : new Date(fallbackMs).toISOString();
    const { since, ageMs } = ageFromIso(sinceIso, params.now);
    items.push({
      id: `ask:${t.id}`,
      kind: "ask",
      status: "waiting",
      title: t.title,
      summary: prompts.join("; "),
      taskId: t.id,
      url: `${baseOrigin}/`,
      since,
      createdAt: since,
      ageMs,
      stalled: ageMs >= STALL_MS,
    });
  }

  for (const pr of params.gatesPrs) {
    const { since, ageMs } = ageFromIso(pr.createdAt, params.now);
    items.push({
      id: `gates-pr:${pr.number}`,
      kind: "gates_pr",
      status: "waiting",
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      author: pr.author,
      url: pr.url,
      since,
      createdAt: since,
      ageMs,
      stalled: ageMs >= STALL_MS,
    });
  }

  for (const s of params.shipNow) {
    const { since, ageMs } = ageFromIso(s.at, params.now);
    items.push({
      id: s.id,
      kind: "ship_now",
      status: "waiting",
      repo: s.repo,
      ...(s.kind === "ship_now" ? { number: s.pr } : {}),
      title: s.kind === "key_proof" ? "Проверка ключа телефона" : `Выпустить сейчас · PR #${s.pr}: ${s.title}`,
      summary: s.reason,
      url: `${baseOrigin}/`,
      since,
      createdAt: since,
      ageMs,
      stalled: ageMs >= STALL_MS,
    });
  }

  items.sort((a, b) => b.ageMs - a.ageMs || a.id.localeCompare(b.id));

  const gatesFact = params.facts.find((f) => f.key === "github.gates_prs");
  const gatesPrsStatus: WaitingResponse["gatesPrsStatus"] = {
    status: gatesFact?.status ?? "unread",
    observedAt: gatesFact?.observed_at != null ? new Date(gatesFact.observed_at).toISOString() : null,
    error: gatesFact?.error ?? null,
  };

  return {
    ok: true,
    generatedAt: new Date(params.now).toISOString(),
    stalledAfterMs: STALL_MS,
    total: items.length,
    stalledCount: items.filter((x) => x.stalled).length,
    gatesPrsStatus,
    items,
  };
}
