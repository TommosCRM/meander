// Hold by itself (Yura, 16 Dec 2026: a task that waits for something outside us stands in Hold). Hold is the list «paused»
// of the file of approvals; his presses write it too. The ORDER «approved» is his and no program writes it.
// The daemon (plan-live.mjs) moves a running task into «paused» when its only open steps wait for something outside — a nightly
// run that has not run yet, a step marked {waits: 'outside'} (its label says for what: Meta's approval, a customer) — and the
// record shows nobody working it (busy.mjs). It takes the task out when that thing arrives (the nightly ran, the step is proven
// or its mark is cleared), but only a task it put there itself: who paused it is kept in stateDir/held.json. A task Yura paused
// by his own press is never taken out by the program; a task he started from the program's Hold is not held again for the
// same wait. Each move writes one line on the task's note and one in the plan's log (planDir/plan.log).

/** A step that waits for something outside and is proven only by a hand «done» (as «by: yuri»), or by its own condition. */
export const waitsOutside = s => s?.waits === 'outside'

/**
 * What the open steps of a task wait for. own: its steps (tasks.json), steps: proveSteps' answer, same order.
 * Returns {outside: [what]} when every open step waits outside (at least one), {unread: why} when an open step could not be
 * read, else {work: what} (the first open step that is work, or «все шаги доказаны»).
 */
export function waitOfTask({ own, steps }) {
  const open = own.map((s, i) => [s, steps[i] ?? {}]).filter(([, p]) => !p.done && !p.aside)
  if (!open.length) return { work: 'все шаги доказаны' }
  const outside = []
  for (const [s, p] of open) {
    if (p.unread) return { unread: p.why ?? s.label }
    if (s.nightly && !p.red && !waitsOutside(s)) { outside.push('ночной прогон ' + s.nightly); continue }
    if (waitsOutside(s) && !p.red) { outside.push(String(s.label ?? '').trim() || 'снаружи'); continue }
    return { work: 'шаг «' + String(s.label ?? '').slice(0, 60) + '»' + (p.red ? ' красный' : '') }
  }
  return { outside }
}

/**
 * The moves of Hold. live: the approved tasks not done ({id, status}). paused, started: the lists of the file of approvals.
 * held: stateDir/held.json, {id: {at, why, released?}}. waitOf: {id: waitOfTask's answer}. busy: {id: reasons}.
 * Returns {paused, held, moves: [{id, line}]}; «approved» is never an input, so it is never an output.
 */
export function holdMoves({ live, paused = [], started = [], held = {}, waitOf = {}, busy = {}, now = Date.now() }) {
  const nextPaused = [...paused], nextHeld = {}, moves = []
  const ids = new Set(live.map(t => t.id))
  for (const [id, h] of Object.entries(held ?? {})) {
    if (!ids.has(id)) continue // done or out of the order: the record of the hold goes
    // Yura took it out of the program's Hold by his own press: the program keeps that it was released, for that wait.
    nextHeld[id] = paused.includes(id) || h.released ? h : { ...h, released: true }
  }
  for (const t of live) {
    // Busy by work (a builder, the gates, a deploy, a merge job) keeps it in the order; a wait the record shows is no work.
    const w = waitOf[t.id], h = nextHeld[t.id], isBusy = (busy?.[t.id] ?? []).some(r => r.kind !== 'waits' && r.kind !== 'peer')
    if (!w || w.unread) continue
    if (h && !h.released && paused.includes(t.id)) {
      if (!w.outside) {
        nextPaused.splice(nextPaused.indexOf(t.id), 1)
        delete nextHeld[t.id]
        moves.push({ id: t.id, line: 'из Hold: ' + h.why + ' — больше не ждёт; дальше: ' + w.work })
      }
      continue
    }
    if (t.status !== 'running' || paused.includes(t.id) || isBusy || !w.outside) continue
    const why = w.outside.join('; ')
    if (h?.released && h.why === why) continue
    nextPaused.push(t.id)
    nextHeld[t.id] = { at: new Date(now).toISOString(), why }
    moves.push({ id: t.id, line: 'в Hold: ждёт ' + why })
  }
  for (const [id, h] of Object.entries(nextHeld)) if (h.released && !(waitOf[id]?.outside && waitOf[id].outside.join('; ') === h.why)) delete nextHeld[id]
  return { paused: nextPaused, held: nextHeld, moves }
}

/** The text of the file of approvals with «paused» replaced: every other field (the order «approved» first) as it was. */
export function theApprovalsAfter(text, paused) {
  const all = JSON.parse(text)
  return JSON.stringify({ ...all, paused }, null, 2)
}

/** The text of tasks.json with each move's line first in the task's note (one such line only, as «открыта снова»). */
export function markHold(text, moves) {
  if (!moves.length) return text
  const all = JSON.parse(text), by = new Map(moves.map(m => [m.id, m.line]))
  for (const t of all) if (by.has(t.id)) t.note = by.get(t.id) + (t.note ? '. ' + String(t.note).replace(/^(в|из) Hold: [^.]*\.\s*/, '') : '')
  return JSON.stringify(all, null, 1)
}
