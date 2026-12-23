import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Act, Live, LiveTask, OpenQuestion, Oracle, Plan, Step, Task, Cores } from '../types'

const PANE = 'the-plan'
const TITLE = 'План Tommos'
// The settings of this box. This copy names placeholders: the running pane sets them (meander.config.example.json shows each).
const DIR = '/path/to/your-repo/inbox/plan'
const OWNER = 'Alex'
const LEAD = 'lead'
const APPROVALS_FILE = 'approvals.json'
// Two files, one writer each: the lead writes tasks.json; only a press of the person here writes the file of approvals (and the lead, when an answer to a question said so).
const TASKS = DIR + '/tasks.json'
const APPROVALS = DIR + '/' + APPROVALS_FILE
const QUESTIONS = DIR + '/questions.json'
// The owner's rule: a task starts when more than half of the cores are free, and stands when more than 80% are busy. The lead says which run (status).
// The live facts are read each ten seconds; older than a minute, the pane says so.
const STALE_MS = 60000

const plan = atom({ plugin: 'the-plan', key: 'plan' } as const, { tasks: [], questions: [], approved: [], paused: [], started: [], checked: [], error: '' }, { shape: 'plan-9' })
const chosen = atom({ plugin: 'the-plan', key: 'chosen' } as const, '', { shape: 'chosen-1' })
const told = atom({ plugin: 'the-plan', key: 'told' } as const, '', { shape: 'told-1' })
const live = atom({ plugin: 'the-plan', key: 'live' } as const, { at: '', error: '', tasks: {} }, { shape: 'live-2' })
const tick = atom({ plugin: 'the-plan', key: 'tick' } as const, 0, { shape: 'tick-1' })

const STATUSES: readonly string[] = ['new', 'running', 'blocked', 'done']
const aText = (v: unknown): string => (typeof v === 'string' ? v : '')
const aList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})

// The rule of whose an ask is stands in daemon/asks.mjs, copied here word for word: a mod imports no file outside its folder.
const ANOTHER = /^(?:Тойто|Toyto|Фронт|Wintermute|ревьюер|лид|сборщик)(?![\p{L}\p{N}])/iu
const isHisAsk = (a: string): boolean => !ANOTHER.test(a.trim())
const HIS_WAIT = /^Ждёт:\s*(?:Юр(?:а|ы|е|у|ой|ий|ия|ию|ием|ии)|Yura|Yuri)(?![\p{L}\p{N}])/iu
const hisWaitOf = (line: string): string => { const s = line.trim(); return !HIS_WAIT.test(s) ? '' : s.replace(HIS_WAIT, '').replace(/^[\s,:—–-]+/, '').replace(/^\((.*)\)$/, '$1').trim() || s }
const whomAnAskWaitsFor = (a: string): string => 'Ждёт: ' + a.trim().replace(/^([^\s:]+(?: \([^)]*\))?):\s*/, '$1 — ')
// An ask is a string or {text, proof?, doneAt?}; one with a doneAt is closed and not shown.
const asksOf = (v: unknown): string[] => (Array.isArray(v) ? v : []).map(a => (typeof a === 'string' ? a : rec(a).doneAt ? '' : aText(rec(a).text))).filter(a => a.trim() !== '')
/** The questions of the lead that wait for him now (questions.json, written by bin/meander-ask and the app). */
function openQuestionsOf(text: string): OpenQuestion[] {
  const all = JSON.parse(text) as unknown
  return (Array.isArray(all) ? all : []).map(rec).filter(q => q.state === 'open').map(q => ({ id: aText(q.id), task: aText(q.task), question: q.desk === true ? aText(q.header) || aText(q.question).slice(0, 200) : aText(q.question) }))
}

// A step is done or not: the bar counts steps, never a guess of a share.
function stepsOf(v: unknown): Step[] {
  if (!Array.isArray(v)) return []
  return v.map(s => ({ label: aText(rec(s).label), done: rec(s).done === true, runs: rec(s).runs === true, red: rec(s).red === true, waits: rec(s).waits === true, unproven: rec(s).unproven === true, unread: rec(s).unread === true, hand: rec(s).hand === true })).filter(s => s.label !== '')
}
// The count: done of the steps the record could read; the steps not read and those marked done by hand with no proof stand apart, in words.
const barOf = (steps: Step[]): string => { const unread = steps.filter(s => s.unread).length, hand = steps.filter(s => s.hand).length; return steps.filter(s => s.done).length + '/' + (steps.length - unread) + (unread ? ' · ' + unread + ' не прочитано' : '') + (hand ? ' · ' + hand + ' рукой' : '') }

function tasksOf(text: string): Task[] {
  const all = JSON.parse(text) as unknown
  if (!Array.isArray(all)) throw new Error('tasks.json не список')
  // Yura, 8 Dec 14:52: a task he took off the window («Они мне не нужны») stays in the plan with offScreen, and the window shows none of it.
  return all.filter(t => !rec(t).offScreen).map(t => {
    const r = rec(t)
    const status = STATUSES.includes(aText(r.status)) ? (aText(r.status) as Task['status']) : 'new'
    return { id: aText(r.id), title: aText(r.title), status, note: aText(r.note), source: aText(r.source), explain: aText(r.explain), check: aText(r.check), asks: asksOf(r.asks), steps: stepsOf(r.steps), prs: Array.isArray(r.prs) ? r.prs.filter((n): n is number => typeof n === 'number') : [], left: aList(r.left) }
  })
}

type Words = { approved: string[]; paused: string[]; started: string[]; checked: string[] }
function approvalsOf(text: string): Words {
  const r = rec(JSON.parse(text))
  return { approved: aList(r.approved), paused: aList(r.paused), started: aList(r.started), checked: aList(r.checked) }
}

const actsOf = (v: unknown): Act[] => (Array.isArray(v) ? v.map(a => ({ text: aText(rec(a).text), since: aText(rec(a).since) })) : [])
function liveOf(text: string): Live {
  const r = rec(JSON.parse(text))
  const tasks: { [id: string]: LiveTask } = {}
  for (const [id, t] of Object.entries(rec(r.tasks))) tasks[id] = { working: rec(t).working === true, now: actsOf(rec(t).now), waits: actsOf(rec(t).waits), steps: stepsOf(rec(t).steps) }
  const b = rec(r.box)
  const box: Cores | undefined = r.box ? { at: aText(b.at), busy1: Number(b.busy1) || 0, busy3: Number(b.busy3) || 0, load: Number(b.load) || 0, cores: Number(b.cores) || 0,
    ...(typeof b.ramAvailMb === 'number' ? { ramAvailMb: b.ramAvailMb } : {}),
    ...(typeof b.psiMemSome === 'number' ? { psiMemSome: b.psiMemSome } : {}),
    ...(typeof b.freeTurn === 'boolean' ? { freeTurn: b.freeTurn } : {}),
    verdict: aText(b.verdict),
    stopped: Array.isArray(b.stopped) ? b.stopped.map(s => ({ task: aText(rec(s).task), title: aText(rec(s).title), since: aText(rec(s).since) })) : [],
    log: Array.isArray(b.log) ? b.log.map(x => ({ at: aText(rec(x).at), text: aText(rec(x).text) })) : [] } : undefined
  const o = rec(r.oracle)
  const oracle: Oracle | undefined = r.oracle ? { at: aText(o.at), ok: o.ok === true, load: typeof o.load === 'number' ? o.load : null, cores: Number(o.cores) || 4, slots: Number(o.slots) || 2, slotsBusy: Number(o.slotsBusy) || 0, ...(typeof o.gatesRunning === 'boolean' ? { gatesRunning: o.gatesRunning } : {}), ...(typeof o.error === 'string' ? { error: o.error } : {}) } : undefined
  return { at: aText(r.at), error: r.ok === false ? aText(r.error) || 'GitHub не ответил' : '', tasks, ...(box ? { box } : {}), ...(oracle ? { oracle } : {}) }
}

/** What a held task waits for: the first «Ждёт: …» line of its «left», or nothing. */
const whatItWaitsFor = (t: Task): string => t.left.map(s => s.trim()).find(s => /^Ждёт:/.test(s)) ?? ''
/** Whom a task waits for: its «Ждёт: …» line, or the first ask of another. */
const whomItWaitsFor = (t: Task): string => whatItWaitsFor(t) || t.asks.filter(a => !isHisAsk(a)).map(whomAnAskWaitsFor)[0] || ''

// In a session that only shows the pane, a press reaches the lead: that session forwards it word for word.
const RELAY = 'Если эта сессия не лид Tommos (' + LEAD + '): перешли сообщение ниже лиду через SendMessage (to: "' + LEAD + '") дословно и больше ничего не делай. Если ты лид, выполни его. '

export const register: Register = on => {
  let seen = ''
  let busy = false
  let pending: { cancel: () => void } | null = null

  on('session.start', async ($, e, next) => {
    const load = async () => {
      try {
        const tasksText = await $.fs.read(TASKS)
        const approvalsText = (await $.fs.exists(APPROVALS)) ? await $.fs.read(APPROVALS) : '{"approved":[]}'
        // A file of questions that cannot be read brings no button; the phone says it in words.
        let questionsText = '[]', questions: OpenQuestion[] = []
        try { if (await $.fs.exists(QUESTIONS)) { questionsText = await $.fs.read(QUESTIONS); questions = openQuestionsOf(questionsText) } } catch {}
        if (tasksText + approvalsText + questionsText === seen) return
        const value: Plan = { tasks: tasksOf(tasksText), questions, ...approvalsOf(approvalsText), error: '' }
        seen = tasksText + approvalsText + questionsText
        await update($, plan, () => value)
      } catch (err) {
        seen = ''
        await update($, plan, p => ({ ...p, error: 'План не прочитан: ' + String(err).slice(0, 120) }))
      }
    }
    const look = async () => {
      if (busy) return
      busy = true
      try {
        const r = await $.process.run(['node', DIR + '/plan-live.mjs'], { timeoutMs: 25000 })
        if (r.exitCode !== 0) throw new Error(r.stderr.slice(0, 120))
        const value = liveOf(r.stdout)
        await update($, live, () => value)
      } catch (err) {
        await update($, live, l => ({ ...l, error: 'Живые данные не прочитаны: ' + String(err).slice(0, 100) }))
      } finally {
        busy = false
      }
    }
    await $.command.register({ name: 'tommos-plan', description: 'Показать окно плана Tommos' })
    await load()
    void look()
    $.clock.every(2000, () => void load())
    $.clock.every(10000, () => void look())
    // The CPU/RAM/Oracle lines read their own files every 2 s (written atomically by meander.service v2).
    $.clock.every(2000, async () => {
      try {
        const raw: Record<string, unknown> = { at: '', tasks: {} }
        try { raw.box = JSON.parse(await $.fs.read(DIR + '/cores.json')) } catch {}
        try { raw.oracle = JSON.parse(await $.fs.read(DIR + '/oracle.json')) } catch {}
        const v = liveOf(JSON.stringify(raw))
        if (v.box || v.oracle) await update($, live, l => ({ ...l, ...(v.box ? { box: v.box } : {}), ...(v.oracle ? { oracle: v.oracle } : {}) }))
      } catch {}
    })
    $.clock.every(1000, () => void $.clock.now().then(n => update($, tick, () => n)))
    void $.ui.open({ id: PANE, title: TITLE })
    return next(e)
  })

  on('command.run', { command: 'tommos-plan' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Окно плана открыто.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const p = await read($, plan)
    const open = await read($, chosen)
    const shown = await read($, told)
    const l = await read($, live)
    const now = await read($, tick)
    const beat = Math.floor(now / 1000)
    const byId = new Map(p.tasks.map(t => [t.id, t]))
    // Yura, 16 Dec 2026, 13:25 and 18:06: a task that waits for something outside us («paused») stands in its own group, Hold:
    // out of the order, with no number and out of the turn, and not among the tasks that wait for approval.
    const held = new Set(p.paused)
    const hold = p.paused.filter((id, i) => p.paused.indexOf(id) === i && byId.has(id) && byId.get(id)!.status !== 'done')
    const ok = p.approved.filter(id => byId.has(id) && byId.get(id)!.status !== 'done' && !held.has(id))
    const waits = p.tasks.filter(t => t.status !== 'done' && !p.approved.includes(t.id) && !held.has(t.id))
    const ready = p.tasks.filter(t => t.status === 'done' && !p.checked.includes(t.id))
    const done = p.tasks.filter(t => t.status === 'done' && p.checked.includes(t.id))
    const number = new Map(ok.map((id, i) => [id, i + 1]))
    const turn = new Set(ok.filter(id => byId.get(id)!.status === 'running' || p.started.includes(id)))

    const save = async (change: (w: Words) => Words, soon: number) => {
      try {
        const before = (await $.fs.exists(APPROVALS)) ? approvalsOf(await $.fs.read(APPROVALS)) : { approved: [], paused: [], started: [], checked: [] }
        const after = change(before)
        await $.fs.write(APPROVALS, JSON.stringify({ ...after, at: new Date(await $.clock.now()).toISOString() }, null, 2))
        await update($, plan, q => ({ ...q, ...after, error: '' }))
        pending?.cancel()
        pending = $.clock.after(soon, () => {
          // The order alone, then the held tasks in a sentence of their own (Yura, 16 Dec 2026).
          const left = after.approved.filter(id => byId.has(id) && byId.get(id)!.status !== 'done' && !after.paused.includes(id))
          const onHold = after.paused.filter((id, i) => after.paused.indexOf(id) === i && byId.has(id) && byId.get(id)!.status !== 'done').map(id => byId.get(id)!.title)
          const runs = new Set(left.filter(id => byId.get(id)!.status === 'running' || after.started.includes(id)))
          const proved = after.checked.filter(id => byId.has(id)).map(id => byId.get(id)!.title)
          const said = left.map((id, i) => i + 1 + '. ' + byId.get(id)!.title + (runs.has(id) ? ' [РАБОТАЕТ]' : ' [ждёт очереди]')).join('; ')
          void $.prompt.submit({ text: RELAY + 'Окно плана: ' + OWNER + ' нажал в окне. Утверждено, по порядку: ' + (said || 'ничего') + '.' + (onHold.length ? ' Hold: ' + onHold.join('; ') + '.' : '') + (proved.length ? ' Проверено, работает: ' + proved.join('; ') + '.' : '') })
        })
      } catch (err) {
        await update($, plan, q => ({ ...q, error: 'Не записано: ' + String(err).slice(0, 120) }))
      }
    }
    const without = (list: string[], id: string) => list.filter(x => x !== id)
    const approve = (id: string) => save(w => ({ ...w, approved: w.approved.includes(id) ? w.approved : [...w.approved, id] }), 15000)
    const drop = (id: string) => save(w => ({ ...w, approved: without(w.approved, id), paused: without(w.paused, id), started: without(w.started, id) }), 15000)
    const works = (id: string) => save(w => ({ ...w, checked: [...without(w.checked, id), id] }), 15000)
    const pause = (id: string) => save(w => ({ ...w, paused: [...without(w.paused, id), id], started: without(w.started, id) }), 3000)
    const start = (id: string) => save(w => ({ ...w, paused: without(w.paused, id), started: [...without(w.started, id), id] }), 3000)
    const move = (id: string, by: 1 | -1) =>
      save(w => {
        // The neighbour is the next one a person sees: a finished task between them keeps its place.
        const other = ok[ok.indexOf(id) + by]
        return other ? { ...w, approved: w.approved.map(x => (x === id ? other : x === other ? id : x)) } : w
      }, 15000)

    const stale = l.at !== '' && now > 0 && now - Date.parse(l.at) > STALE_MS
    const SPIN = ['◐', '◓', '◑', '◒']

    const stateOf = (t: Task) => {
      const x = l.tasks[t.id]
      if (l.box?.stopped.some(s => s.task === t.id)) return { mark: '⏸', color: 'magenta' }
      if (x?.working) return { mark: SPIN[beat % 4]!, color: 'green' }
      if (turn.has(t.id)) return { mark: '…', color: 'yellow' }
      return { mark: '·', color: undefined }
    }
    const cellOf = (s: Step) => (s.done ? '█' : s.runs ? (beat % 2 ? '▓' : '▒') : s.red ? '█' : s.waits ? '…' : '░')
    const inkOf = (s: Step) => (s.done ? 'green' : s.red ? 'red' : s.runs ? 'cyan' : s.waits ? 'yellow' : undefined)

    const row = (t: Task) => {
      const mine = number.has(t.id)
      const steps = l.tasks[t.id]?.steps.length ? l.tasks[t.id]!.steps : t.steps
      const st = mine ? stateOf(t) : null
      // «Задать вопрос» stands only when something waits for him: an open question of the task, an ask of his (23 Dec 2026), or a
      // «Ждёт: Юра …» line (his words of 9 Dec 19:55).
      const hisWaits = t.left.map(s => s.trim()).filter(s => hisWaitOf(s) !== '')
      const toAsk = [...p.questions.filter(q => q.task === t.id).map(q => '«' + q.question + '» (' + q.id + ', уже стоит в Meander)'), ...t.asks.filter(isHisAsk), ...hisWaits.map(hisWaitOf)]
      // The same words as on the phone: a question that stands is answered, one that does not yet is asked (23 Dec 2026, 17:57).
      const toDecide = p.questions.some(q => q.task === t.id) ? 'Ответить на вопрос' : 'Задать вопрос'
      // A task on Hold, and a blocked one that waits for nothing of his, says whom it waits for.
      const waitsFor = t.status !== 'done' && (held.has(t.id) || (t.status === 'blocked' && toAsk.length === 0)) ? whomItWaitsFor(t) : ''
      return (
        <Box flexDirection="column" key={'row-' + t.id}>
          <Button key={'open-' + t.id} plain onPress={() => update($, chosen, c => (c === t.id ? '' : t.id))}>
            {mine ? number.get(t.id) + '. ' : held.has(t.id) ? '' : t.status === 'done' ? (p.checked.includes(t.id) ? '✓ ' : '○ ') : '? '}
            {st && <Text color={st.color}>{st.mark + ' '}</Text>}
            {toAsk.length > 0 ? <Text color="red">{t.title}</Text> : t.title}
          </Button>
          {waitsFor !== '' && <Text dimColor>{'   ' + waitsFor}</Text>}
          {/* A row in Hold offers «Запуск», which takes it back into the order (Yura, 16 Dec 2026). */}
          {held.has(t.id) && t.status !== 'done' && (
            <Box flexDirection="row" paddingLeft={3}>
              <Button key={'start-' + t.id} label="Запуск" onPress={() => start(t.id)} />
            </Box>
          )}
          {mine && steps.length > 0 && (
            <Text>
              {'   '}
              {steps.map(s => <Text color={inkOf(s)} dimColor={inkOf(s) === undefined}>{cellOf(s)}</Text>)}
              {' ' + barOf(steps)}
            </Text>
          )}
          {open === t.id && (
            <Box flexDirection="column" paddingLeft={2}>
              {t.note !== '' && <Text>{t.note}</Text>}
              {t.prs.length > 0 && <Text dimColor>{'PR ' + t.prs.map(n => '#' + n).join(' ')}</Text>}
              {[...t.asks.filter(isHisAsk), ...hisWaits.filter(s => s !== waitsFor)].map(a => <Text color="red">{'? ' + a}</Text>)}
              {t.asks.filter(a => !isHisAsk(a)).map(whomAnAskWaitsFor).filter(a => a !== waitsFor).map(a => <Text color="yellow">{'… ' + a}</Text>)}
              {steps.map(s => <Text color={inkOf(s)} dimColor={inkOf(s) === undefined}>{(s.done ? '✓ ' : s.runs ? '▶ ' : s.red ? '✗ ' : s.waits ? '… ' : '· ') + s.label}</Text>)}
              {t.source !== '' && <Text dimColor>{t.source}</Text>}
              {t.status !== 'done' && shown === t.id && t.explain.split('\n').map(line => <Text color="cyan">{line}</Text>)}
              {t.status !== 'done' && shown === t.id && t.explain === '' && <Text color="cyan">Пояснения ещё нет.</Text>}
              {t.status === 'done' && shown === t.id && (t.check === '' ? ['Как проверить, ещё не написано.'] : t.check.split('\n')).map(line => <Text color="cyan">{line}</Text>)}
              {t.status === 'done' && !p.checked.includes(t.id) && (
                <Box flexDirection="row" gap={1} flexWrap="wrap">
                  {shown !== t.id && <Button key={'how-' + t.id} label="Как проверить" onPress={() => update($, told, () => t.id)} />}
                  <Button key={'works-' + t.id} label="Проверил = работает" onPress={() => works(t.id)} />
                </Box>
              )}
              {t.status !== 'done' && (
                <Box flexDirection="row" gap={1} flexWrap="wrap">
                  {shown !== t.id && <Button key={'tell-' + t.id} label="Пояснить понятно" onPress={() => update($, told, () => t.id)} />}
                  {shown === t.id && (
                    <Button key={'ask-' + t.id} label="Всё равно непонятно" onPress={() => void $.prompt.submit({ text: RELAY + 'Окно плана: ' + OWNER + ' нажал «Всё равно непонятно» у задачи «' + t.title + '» (' + t.id + '). Поясни её проще, в чате и в поле explain.' })} />
                  )}
                  {toAsk.length > 0 && (
                    <Button key={'decide-' + t.id} label={toDecide} onPress={() => void $.prompt.submit({ text: RELAY + 'Окно плана: ' + OWNER + ' нажал «' + toDecide + '» у задачи «' + t.title + '» (' + t.id + '). Открой AskUserQuestion: один вопрос, первый из: ' + toAsk.join('; ') + '.' })} />
                  )}
                  {mine && turn.has(t.id) && <Button key={'pause-' + t.id} label="Hold" onPress={() => pause(t.id)} />}
                  {mine && !turn.has(t.id) && <Button key={'start-' + t.id} label="Запуск" onPress={() => start(t.id)} />}
                  {!mine && !held.has(t.id) && <Button key={'yes-' + t.id} label="Утвердить" onPress={() => approve(t.id)} />}
                  {(number.get(t.id) ?? 1) > 1 && <Button key={'up-' + t.id} label="Выше" onPress={() => move(t.id, -1)} />}
                  {mine && number.get(t.id)! < ok.length && <Button key={'down-' + t.id} label="Ниже" onPress={() => move(t.id, 1)} />}
                  {mine && <Button key={'no-' + t.id} label="Снять" onPress={() => drop(t.id)} />}
                </Box>
              )}
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {p.error !== '' && <Text color="red">{p.error}</Text>}
        {l.error !== '' && <Text color="red">{l.error}</Text>}
        {stale && <Text color="red">Живые данные старше минуты.</Text>}
        {l.box && (() => {
          const pct = Math.max(0, Math.min(100, l.box!.busy1))
          const width = 24, full = Math.round((pct / 100) * width)
          const ink = pct > 80 ? 'red' : pct < 55 ? 'green' : 'yellow'
          const ramFreeGb = typeof l.box!.ramAvailMb === 'number' ? (l.box!.ramAvailMb / 1024).toFixed(1) : null
          const ramInk = typeof l.box!.ramAvailMb !== 'number' ? undefined : l.box!.ramAvailMb < 8192 ? 'red' : l.box!.ramAvailMb < 16384 ? 'yellow' : 'green'
          return (
            <Box flexDirection="column">
              <Text>
                <Text bold>{'Hetzner: '}</Text>
                <Text color={ink}>{'█'.repeat(full)}</Text>
                <Text dimColor>{'░'.repeat(width - full)}</Text>
                <Text color={ink}>{' ' + pct + '% '}</Text>
                <Text dimColor>{'(' + l.box!.load + '/' + l.box!.cores + 'c)'}</Text>
                {ramFreeGb !== null && <Text color={ramInk}>{'  RAM free ' + ramFreeGb + 'G'}</Text>}
              </Text>
              {l.box!.verdict !== '' && <Text dimColor>{l.box!.verdict}</Text>}
            </Box>
          )
        })()}
        {l.oracle && (() => {
          const o = l.oracle!
          const pct = o.ok && o.load !== null ? Math.max(0, Math.min(100, Math.round((o.load / Math.max(1, o.cores)) * 100))) : 0
          const width = 24, full = Math.round((pct / 100) * width)
          const ink = !o.ok ? 'red' : o.gatesRunning ? 'yellow' : pct > 80 ? 'red' : pct < 55 ? 'green' : 'yellow'
          return (
            <Text>
              <Text bold>{'Oracle:  '}</Text>
              <Text color={ink}>{o.ok ? '█'.repeat(full) : '░'.repeat(width)}</Text>
              <Text dimColor>{o.ok ? '░'.repeat(width - full) : ''}</Text>
              <Text color={ink}>{!o.ok ? ' offline' : o.gatesRunning ? ' gates' : ' ' + o.load + '/' + o.cores + 'c'}</Text>
            </Text>
          )
        })()}
        {(l.box || l.oracle) && <Text> </Text>}
        <Text bold>Утверждено ({ok.length})</Text>
        {ok.length === 0 && <Text dimColor>Пока ничего. Нажмите задачу, потом «Утвердить».</Text>}
        {ok.map(id => row(byId.get(id)!))}
        <Text> </Text>
        <Text bold>Hold ({hold.length})</Text>
        {hold.map(id => row(byId.get(id)!))}
        <Text> </Text>
        <Text bold>Ждёт вашего утверждения ({waits.length})</Text>
        {waits.map(row)}
        <Text> </Text>
        <Text bold>Готово, проверяй ({ready.length})</Text>
        {ready.map(row)}
        <Text> </Text>
        <Text bold>Завершено ({done.length})</Text>
        {done.map(row)}
      </Box>
    )
  })
}
