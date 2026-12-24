// Hardware-Passkey-signed «Выпустить сейчас» requests on the owner's phone.
// One file, ship-now.json in the plan's folder: bin/meander-ship-now writes an open request,
// the phone signs a canonical payload via WebAuthn ES256 (FaceID/TouchID, userVerification=required).
// NEVER uses answers.key: the private key exists only inside the owner's iPhone Secure Enclave.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'

export const SHIP_NOW_FILE = 'ship-now.json'
export const DEFAULT_REPO = 'TommosCRM/tommos'
export const SHIP_NOW_TTL_SECONDS = 7200
export const KEY_PROOF_TTL_SECONDS = 300
export const ZERO_SHA = '0000000000000000000000000000000000000000'

const ID_RE = /^sn-[0-9a-f]{8}$/
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA_RE = /^[0-9a-f]{40}$/
const KINDS = new Set(['ship_now', 'key_proof'])
const STATES = new Set(['open', 'signed', 'cancelled', 'withdrawn'])

/** Deterministic canonical JSON string (exact fixed key order, zero spaces) signed by the phone Passkey. */
export function canonicalShipNowPayload(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('invalid payload')
  const { v, action, repo, pr, sha, issued_at, expires_at } = p
  if (v !== 1) throw new Error('unsupported payload version')
  if (action !== 'ship_now' && action !== 'ship_now_key_proof') throw new Error('unsupported payload action')
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) throw new Error('invalid repo')
  if (!Number.isInteger(pr) || pr < 0) throw new Error('invalid pr')
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error('invalid sha')
  if (!Number.isInteger(issued_at) || !Number.isInteger(expires_at) || expires_at <= issued_at) throw new Error('invalid timestamps')
  return JSON.stringify({ v, action, repo, pr, sha, issued_at, expires_at })
}

/** WebAuthn challenge = base64url(SHA-256(canonicalPayloadBytes)). */
export function shipNowChallenge(payload) {
  const bytes = Buffer.from(canonicalShipNowPayload(payload), 'utf8')
  return createHash('sha256').update(bytes).digest('base64url')
}

/** Builds the canonical payload for an open request at the current moment (nowMs). */
export function buildShipNowPayload(entry, nowMs = Date.now()) {
  const issued_at = Math.floor(nowMs / 1000)
  if (entry.kind === 'key_proof') {
    return {
      v: 1,
      action: 'ship_now_key_proof',
      repo: entry.repo,
      pr: 0,
      sha: ZERO_SHA,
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
    issued_at,
    expires_at: issued_at + SHIP_NOW_TTL_SECONDS,
  }
}

/** PR comment block carrying the Passkey-signed proof for CI v2 / auto-enqueue / scripts/merge. */
export function formatShipNowComment(proof) {
  return '<!-- tommos-ship-now:v1\n' + JSON.stringify(proof) + '\n-->'
}

/** Validates an entry read from ship-now.json before showing or signing it. */
export function isShipNowEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false
  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) return false
  if (typeof e.at !== 'string' || !e.at.trim()) return false
  if (typeof e.repo !== 'string' || !REPO_RE.test(e.repo)) return false
  if (!KINDS.has(e.kind) || !STATES.has(e.state)) return false
  if (typeof e.title !== 'string' || !e.title.trim() || e.title.length > 300) return false
  if (typeof e.reason !== 'string' || !e.reason.trim() || e.reason.length > 4000) return false
  if (e.kind === 'key_proof') {
    return e.pr === 0 && e.sha === ZERO_SHA
  }
  return Number.isInteger(e.pr) && e.pr > 0 && typeof e.sha === 'string' && SHA_RE.test(e.sha)
}

/** Creates a validated open entry for ship-now.json. */
export function aShipNowRequest({ repo = DEFAULT_REPO, pr, sha, title, reason, kind = 'ship_now' }, nowMs = Date.now()) {
  const entry = {
    id: 'sn-' + randomBytes(4).toString('hex'),
    at: new Date(nowMs).toISOString(),
    repo: String(repo || DEFAULT_REPO).trim(),
    pr: kind === 'key_proof' ? 0 : Number(pr),
    sha: kind === 'key_proof' ? ZERO_SHA : String(sha || '').trim().toLowerCase(),
    title: String(title || '').trim(),
    reason: String(reason || '').trim(),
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
