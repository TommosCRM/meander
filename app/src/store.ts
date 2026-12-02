/**
 * What the app keeps of its own, in secrets/state.json (mode 0600, never in git): the passkeys, the sessions and the
 * one-time links (each by the SHA-256 of its secret, never the secret), and the phones' push subscriptions.
 */
import { existsSync, readFileSync, renameSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

export type APasskey = { id: string; publicKey: string; counter: number; transports?: string[] };
export type ASubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type State = {
  passkeys: APasskey[];
  sessions: Record<string, { until: number }>;
  links: Record<string, { until: number; used: boolean }>;
  subscriptions: ASubscription[];
};

export const SESSION_MS = 30 * 24 * 3600_000;
export const LINK_MS = 15 * 60_000;
export const aSecret = () => randomBytes(32).toString("base64url");
export const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

export class Store {
  private file: string;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "state.json");
  }
  read(): State {
    const empty: State = { passkeys: [], sessions: {}, links: {}, subscriptions: [] };
    if (!existsSync(this.file)) return empty;
    return { ...empty, ...(JSON.parse(readFileSync(this.file, "utf8")) as Partial<State>) };
  }
  change(f: (s: State) => void): State {
    const s = this.read();
    f(s);
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
    return s;
  }

  /** A one-time link of registration: its secret goes to the owner by the courier only; we keep its hash. 15 minutes, one use. */
  aJoinLink(now: number): string {
    const secret = aSecret();
    this.change((s) => {
      for (const [h, l] of Object.entries(s.links)) if (l.until < now || l.used) delete s.links[h];
      s.links[hashOf(secret)] = { until: now + LINK_MS, used: false };
    });
    return secret;
  }
  aLinkHolds(secret: string, now: number): boolean {
    const l = this.read().links[hashOf(secret)];
    return !!l && !l.used && l.until >= now;
  }
  useTheLink(secret: string, now: number): boolean {
    let ok = false;
    this.change((s) => { const l = s.links[hashOf(secret)]; if (l && !l.used && l.until >= now) { l.used = true; ok = true; } });
    return ok;
  }

  aSession(now: number): string {
    const secret = aSecret();
    this.change((s) => {
      for (const [h, x] of Object.entries(s.sessions)) if (x.until < now) delete s.sessions[h];
      s.sessions[hashOf(secret)] = { until: now + SESSION_MS };
    });
    return secret;
  }
  aSessionHolds(secret: string | null, now: number): boolean {
    if (!secret) return false;
    const x = this.read().sessions[hashOf(secret)];
    return !!x && x.until >= now;
  }
  endTheSession(secret: string | null) {
    if (secret) this.change((s) => { delete s.sessions[hashOf(secret)]; });
  }
}
