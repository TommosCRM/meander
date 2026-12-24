// Client-side pre-FaceID WYSIWYS check for «Выпустить сейчас».
// Pure Web Crypto module (browser + Safari/iOS WebView + Bun test): compares the server's payload
// and WebAuthn challenge against the exact card currently drawn on screen BEFORE calling Face ID.
// If even one field (repo, pr, sha, action, words=sha256(title+"\n"+reason), TTL, or challenge)
// differs, Face ID is NEVER called and the page shows «Запрос изменился. Прочитайте его ещё раз.».

export const SHIP_NOW_CHANGED_MSG = "Запрос изменился. Прочитайте его ещё раз.";

export type ShownShipNowCard = {
  id: string;
  at: string;
  repo: string;
  pr: number;
  sha: string;
  title: string;
  reason: string;
  kind: "ship_now" | "key_proof";
};

export type ShipNowPayloadShape = {
  v: 1;
  action: "ship_now" | "ship_now_key_proof";
  repo: string;
  pr: number;
  sha: string;
  words: string;
  issued_at: number;
  expires_at: number;
};

const SHA_RE = /^[0-9a-f]{40}$/;
const WORDS_RE = /^[0-9a-f]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

async function sha256Bytes(text: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(buf);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function shipNowWordsHashWeb(title: string, reason: string): Promise<string> {
  return bytesToHex(await sha256Bytes(`${title}\n${reason}`));
}

export function canonicalShipNowPayloadWeb(p: ShipNowPayloadShape): string {
  return JSON.stringify({
    v: p.v,
    action: p.action,
    repo: p.repo,
    pr: p.pr,
    sha: p.sha,
    words: p.words,
    issued_at: p.issued_at,
    expires_at: p.expires_at,
  });
}

export async function shipNowChallengeWeb(p: ShipNowPayloadShape): Promise<string> {
  return bytesToBase64Url(await sha256Bytes(canonicalShipNowPayloadWeb(p)));
}

/**
 * Verifies BEFORE Face ID that the payload and WebAuthn challenge returned by `/api/ship-now/options`
 * match the exact card shown to the owner on screen (repo, pr, sha, kind, title, reason -> words, TTL, challenge).
 */
export async function verifyServerChallengeMatchesCard(
  shownCard: ShownShipNowCard,
  serverPayload: unknown,
  serverChallenge: unknown,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const fail = { ok: false as const, message: SHIP_NOW_CHANGED_MSG };
  if (!serverPayload || typeof serverPayload !== "object" || Array.isArray(serverPayload)) return fail;
  if (typeof serverChallenge !== "string" || !serverChallenge) return fail;
  const p = serverPayload as Record<string, unknown>;

  const expectedAction = shownCard.kind === "key_proof" ? "ship_now_key_proof" : "ship_now";
  const maxTtl = shownCard.kind === "key_proof" ? 300 : 7200;

  if (p.v !== 1) return fail;
  if (p.action !== expectedAction) return fail;
  if (typeof p.repo !== "string" || !REPO_RE.test(p.repo) || p.repo !== shownCard.repo) return fail;
  if (!Number.isInteger(p.pr) || p.pr !== shownCard.pr) return fail;
  if (typeof p.sha !== "string" || !SHA_RE.test(p.sha) || p.sha !== shownCard.sha.toLowerCase()) return fail;
  if (!Number.isInteger(p.issued_at) || !Number.isInteger(p.expires_at)) return fail;
  const ttl = (p.expires_at as number) - (p.issued_at as number);
  if (ttl <= 0 || ttl > maxTtl) return fail;

  const expectedWords = await shipNowWordsHashWeb(shownCard.title, shownCard.reason);
  if (typeof p.words !== "string" || !WORDS_RE.test(p.words) || p.words !== expectedWords) return fail;

  const expectedChallenge = await shipNowChallengeWeb(p as ShipNowPayloadShape);
  if (expectedChallenge !== serverChallenge) return fail;

  return { ok: true };
}

export type OptionsResponse = {
  ok: boolean;
  status: number;
  payload?: unknown;
  options?: { challenge?: unknown; [k: string]: unknown };
  error?: string;
};

export type VerifyResponse = {
  ok: boolean;
  status: number;
  error?: string;
};

/**
 * The page's own «Выпустить сейчас» press handler: requests options, verifies WYSIWYS locally BEFORE
 * calling Face ID, and refuses without ever invoking WebAuthn if anything changed since the card was drawn.
 */
export async function runShipNowPress(params: {
  card: ShownShipNowCard;
  requestOptions: (id: string) => Promise<OptionsResponse>;
  runWebAuthn: (options: Record<string, unknown>) => Promise<unknown>;
  submitVerify: (id: string, assertion: unknown) => Promise<VerifyResponse>;
  onChanged: (message: string) => Promise<void> | void;
  onError: (message: string) => Promise<void> | void;
}): Promise<boolean> {
  const opt = await params.requestOptions(params.card.id);
  if (!opt.ok || !opt.options) {
    await params.onError("Не начато: " + (opt.error ?? opt.status));
    return false;
  }

  const check = await verifyServerChallengeMatchesCard(params.card, opt.payload, opt.options.challenge);
  if (!check.ok) {
    await params.onChanged(check.message);
    return false;
  }

  const assertion = await params.runWebAuthn(opt.options);
  const res = await params.submitVerify(params.card.id, assertion);
  if (!res.ok) {
    if (res.status === 409 && res.error === SHIP_NOW_CHANGED_MSG) {
      await params.onChanged(SHIP_NOW_CHANGED_MSG);
      return false;
    }
    await params.onError("Не подписано: " + (res.error ?? res.status));
    return false;
  }
  return true;
}
