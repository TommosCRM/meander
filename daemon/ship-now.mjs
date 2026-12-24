// Hardware-Passkey-signed «Выпустить сейчас» requests on the owner's phone.
// One file, ship-now.json in the plan's folder: bin/meander-ship-now writes an open request,
// the phone signs a canonical payload via WebAuthn ES256 (FaceID/TouchID, userVerification=required).
// NEVER uses answers.key: the private key exists only inside the owner's iPhone Secure Enclave.
// WYSIWYS: payload binds `words = sha256(title + "\n" + reason)` so the phone signs the exact words shown.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'

export const SHIP_NOW_FILE = 'ship-now.json'
export const DEFAULT_REPO = 'TommosCRM/tommos'
export const SHIP_NOW_TTL_SECONDS = 7200
export const KEY_PROOF_TTL_SECONDS = 300
export const ZERO_SHA = '0000000000000000000000000000000000000000'
export const SHIP_NOW_CHANGED_MSG = 'Запрос изменился. Прочитайте его ещё раз.'

const ID_RE = /^sn-[0-9a-f]{8}$/
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA_RE = /^[0-9a-f]{40}$/
const WORDS_RE = /^[0-9a-f]{64}$/
const MARKER_RE = /<!--\s*tommos-ship-now-/i
const KINDS = new Set(['ship_now', 'key_proof'])
const STATES = new Set(['open', 'signed', 'cancelled', 'withdrawn'])

/** SHA-256 hex digest of `${title}\n${reason}` bound into the canonical signed payload (WYSIWYS). */
export function shipNowWordsHash(title, reason) {
  if (typeof title !== 'string' || typeof reason !== 'string') throw new Error('invalid title or reason')
  return createHash('sha256').update(Buffer.from(`${title}\n${reason}`, 'utf8')).digest('hex')
}

/** Deterministic canonical JSON string (exact fixed key order, zero spaces) signed by the phone Passkey. */
export function canonicalShipNowPayload(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('invalid payload')
  const { v, action, repo, pr, sha, words, issued_at, expires_at } = p
  if (v !== 1) throw new Error('unsupported payload version')
  if (action !== 'ship_now' && action !== 'ship_now_key_proof') throw new Error('unsupported payload action')
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) throw new Error('invalid repo')
  if (!Number.isInteger(pr) || pr < 0) throw new Error('invalid pr')
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error('invalid sha')
  if (typeof words !== 'string' || !WORDS_RE.test(words)) throw new Error('invalid words hash')
  if (!Number.isInteger(issued_at) || !Number.isInteger(expires_at) || expires_at <= issued_at) throw new Error('invalid timestamps')
  return JSON.stringify({ v, action, repo, pr, sha, words, issued_at, expires_at })
}

/** WebAuthn challenge = base64url(SHA-256(canonicalPayloadBytes)). */
export function shipNowChallenge(payload) {
  const bytes = Buffer.from(canonicalShipNowPayload(payload), 'utf8')
  return createHash('sha256').update(bytes).digest('base64url')
}

/** Builds the canonical payload for an open request at the current moment (nowMs). */
export function buildShipNowPayload(entry, nowMs = Date.now()) {
  const issued_at = Math.floor(nowMs / 1000)
  const words = shipNowWordsHash(entry.title, entry.reason)
  if (entry.kind === 'key_proof') {
    return {
      v: 1,
      action: 'ship_now_key_proof',
      repo: entry.repo,
      pr: 0,
      sha: ZERO_SHA,
      words,
      issued_at,
      expires_at: issued_at + KEY_PROOF_TTL_SECONDS,
    }
  }
  return {
    v: 1,
    action: 'ship_now',
    repo: entry.repo,
    pr: entry.pr,
    sha: entry.sha,
    words,
    issued_at,
    expires_at: issued_at + SHIP_NOW_TTL_SECONDS,
  }
}

/**
 * PR comment block carrying the exact visible Title and Reason beside the Passkey-signed proof.
 * CI v2 / auto-enqueue / scripts/merge recompute `words = sha256(title + "\n" + reason)` from these
 * visible lines and refuse any comment whose words differ from `proof.payload.words`.
 */
export function formatShipNowComment(entry) {
  if (!entry || typeof entry !== 'object' || !entry.proof) throw new Error('missing signed proof')
  const { title, reason, proof } = entry
  if (typeof title !== 'string' || typeof reason !== 'string') throw new Error('missing title or reason')
  if (MARKER_RE.test(title) || MARKER_RE.test(reason) || title.includes('\r') || reason.includes('\r')) {
    throw new Error('title or reason contains disallowed comment marker or CR')
  }
  const expectedWords = shipNowWordsHash(title, reason)
  if (proof?.payload?.words !== expectedWords) {
    throw new Error('title/reason hash does not match signed proof words')
  }
  const pr = proof.payload.pr
  const sha = proof.payload.sha
  const header =
    proof.payload.action === 'ship_now_key_proof'
      ? '**Проверка ключа телефона**'
      : `**Выпустить сейчас · PR #${pr} (\`${sha.slice(0, 9)}\`)**`
  return [
    header,
    '<!-- tommos-ship-now-title:start -->',
    title,
    '<!-- tommos-ship-now-title:end -->',
    '<!-- tommos-ship-now-reason:start -->',
    reason,
    '<!-- tommos-ship-now-reason:end -->',
    '<!-- tommos-ship-now:v1',
    JSON.stringify(proof),
    '-->',
  ].join('\n')
}

/** Validates an entry read from ship-now.json before showing or signing it. */
export function isShipNowEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false
  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) return false
  if (typeof e.at !== 'string' || !e.at.trim()) return false
  if (typeof e.repo !== 'string' || !REPO_RE.test(e.repo)) return false
  if (!KINDS.has(e.kind) || !STATES.has(e.state)) return false
  if (typeof e.title !== 'string' || !e.title.trim() || e.title.length > 300 || e.title.includes('\r') || MARKER_RE.test(e.title)) return false
  if (typeof e.reason !== 'string' || !e.reason.trim() || e.reason.length > 4000 || e.reason.includes('\r') || MARKER_RE.test(e.reason)) return false
  if (e.kind === 'key_proof') {
    return e.pr === 0 && e.sha === ZERO_SHA
  }
  return Number.isInteger(e.pr) && e.pr > 0 && typeof e.sha === 'string' && SHA_RE.test(e.sha)
}

/** Creates a validated open entry for ship-now.json. */
export function aShipNowRequest({ repo = DEFAULT_REPO, pr, sha, title, reason, kind = 'ship_now' }, nowMs = Date.now()) {
  const norm = s => String(s || '').replace(/\r\n?/g, '\n').trim()
  const entry = {
    id: 'sn-' + randomBytes(4).toString('hex'),
    at: new Date(nowMs).toISOString(),
    repo: String(repo || DEFAULT_REPO).trim(),
    pr: kind === 'key_proof' ? 0 : Number(pr),
    sha: kind === 'key_proof' ? ZERO_SHA : String(sha || '').trim().toLowerCase(),
    title: norm(title),
    reason: norm(reason),
    kind,
    state: 'open',
    proof: null,
    signedAt: null,
  }
  if (!isShipNowEntry(entry)) throw new Error('неверный формат запроса ship-now')
  return entry
}

/** Reads ship-now.json; missing file returns [], corrupted JSON throws. */
export function readShipNow(file) {
  let raw
  try { raw = readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const all = JSON.parse(raw)
  if (!Array.isArray(all)) throw new Error('ship-now.json не список')
  return all
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** Atomic locked update of ship-now.json (shared by bin/meander-ship-now and the Meander server). */
export function changeShipNow(file, f) {
  const lock = file + '.lock'
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) { rmSync(lock, { recursive: true, force: true }); continue } } catch {}
      if (i >= 100) throw new Error('ship-now.json занят другим писателем')
      pause(20)
    }
  }
  try {
    const all = readShipNow(file)
    const before = JSON.stringify(all)
    const out = f(all)
    if (JSON.stringify(all) !== before) {
      const tmp = file + '.' + process.pid + '.tmp'
      writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 })
      renameSync(tmp, file)
    }
    return out
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}
