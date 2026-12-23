/**
 * When the phone is pushed: only when a task becomes «Готово, проверяй», or work stands — its tests
 * are red, its pull request has a conflict, or a task in turn has done nothing for 4 hours. At most one push in 10
 * minutes: what comes inside the bound waits and goes in the next push, together. Pure: the server hands it each new
 * look of the plan and the clock; it answers what to send now.
 */
import { sectionsOf, type Live, type Task, type Words } from "./plan";

export const THE_BOUND_MS = 10 * 60_000;
export const STILL_FOR_MS = 4 * 3600_000;

export type ALook = { tasks: Task[]; words: Words; live: Live; conflicts: ReadonlySet<string> };
/** url and tag: a push that opens its own thing (a question) and does not replace the push of the plan. */
export type APush = { title: string; body: string; lines: string[]; url?: string; tag?: string };

const RED = /тесты красные|смысловая проверка отказала/;

export class ThePushRule {
  private seen: { ready: Set<string>; red: Set<string>; conflict: Set<string> } | null = null;
  private quietSince = new Map<string, number>();
  private toldStill = new Set<string>();
  private waiting: string[] = [];
  private lastPushAt = -Infinity;

  /** Each look of the plan: what to push now, or null. */
  observe(look: ALook, now: number): APush | null {
    const s = sectionsOf(look.tasks, look.words);
    const byId = new Map(look.tasks.map((t) => [t.id, t]));
    const title = (id: string) => byId.get(id)?.title || id;
    // A held task that is approved is watched as before it was held: its red tests and its conflict still push.
    const watched = [...s.ok, ...s.hold.filter((id) => look.words.approved.includes(id))];
    const red = new Set(watched.filter((id) => { const l = look.live.tasks[id]; return !!l && (l.steps.some((x) => x.red) || l.waits.some((w) => RED.test(w.text))); }));
    const conflict = new Set(watched.filter((id) => look.conflicts.has(id)));
    const ready = new Set(s.ready);
    const lines: string[] = [];
    if (this.seen) {
      for (const id of ready) if (!this.seen.ready.has(id)) lines.push("Готово, проверяй: " + title(id));
      for (const id of red) if (!this.seen.red.has(id)) lines.push("Тесты красные: " + title(id));
      for (const id of conflict) if (!this.seen.conflict.has(id)) lines.push("Конфликт с main: " + title(id));
    }
    // A task in turn that does nothing: since when, by the live look; one push for each stretch of 4 hours of nothing.
    for (const id of s.turn) {
      // The computed line (the record's «Ждёт: …» or «Сборщик работает») says someone or something moves it: no nag.
      const l = look.live.tasks[id];
      if (l?.working || l?.nag === false) { this.quietSince.delete(id); this.toldStill.delete(id); continue; }
      const since = this.quietSince.get(id) ?? now;
      this.quietSince.set(id, since);
      if (now - since >= STILL_FOR_MS && !this.toldStill.has(id)) { this.toldStill.add(id); lines.push("Стоит 4 ч: " + title(id)); }
    }
    for (const id of [...this.quietSince.keys()]) if (!s.turn.includes(id)) { this.quietSince.delete(id); this.toldStill.delete(id); }
    this.seen = { ready, red, conflict };
    this.waiting.push(...lines.filter((l) => !this.waiting.includes(l)));
    if (!this.waiting.length || now - this.lastPushAt < THE_BOUND_MS) return null;
    const out = this.waiting;
    this.waiting = [];
    this.lastPushAt = now;
    return { title: "Meander", body: out.join("\n"), lines: out };
  }
}
