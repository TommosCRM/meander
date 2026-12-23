import type { Register } from 'claude-code'

// One question of the lead stands in the window at the desk (AskUserQuestion) and on the owner's phone (Meander); the first answer
// wins and the other place closes. The phone's side is ../bin/meander-ask --desk: it writes the question, waits for an answer with
// the app's true signature, and takes the question back when it is stopped.

/** The task a question is about, named by the lead in the call's metadata.source, «task: <id>». The mod never guesses one. */
const taskOf = (source: unknown) => /^task:\s*(\S+)$/.exec(String(source ?? '').trim())?.[1]

export const register: Register = on => {
  // The window is drawn only after every PreToolUse hook let the call pass: a question the hooks refuse (the format, autonomy) never
  // gets here, so it never goes to the phone.
  const opened = new Map<string, () => void>()
  on('ui.render', { component: 'AskUserQuestion' }, ($, e, next) => {
    opened.get(e.props.tool_use_id ?? '')?.()
    return next(e)
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const task = taskOf(e.metadata?.source), [q] = e.questions
    if (!task || !q || e.questions.length !== 1) return next(e)
    const ask = $.plugin.root + '/../bin/meander-ask'
    let isAsked = false, isWritten = (_id: string) => {}
    const written = new Promise<string>(known => { isWritten = known })
    const phone = (async () => {
      await new Promise<void>(open => opened.set(e.tool_use_id, open))
      isAsked = true
      let id = '', out = '', why = ''
      for await (const { stream, text } of $.process.spawn({ argv: [ask, '--desk'], input: JSON.stringify({ ...q, task }) })) {
        if (stream === 'stderr') { why += text; continue }
        out += text
        const said = out.split('\n').slice(0, -1)
        if (said[0] && !id) { id = said[0]; isWritten(id); $.ui.notice(e.tool_use_id, 'Вопрос стоит и на телефоне, в Meander') }
        if (said[1]) return String((JSON.parse(said[1]) as { answer: unknown }).answer)
      }
      if (!id) $.ui.notice(e.tool_use_id, 'Вопрос только здесь. ' + why.trim())
      return undefined
    })().catch(error => { if (isAsked) $.ui.notice(e.tool_use_id, 'Вопрос только здесь. ' + String(error)); return undefined }).finally(() => isWritten(''))
    /** Takes the question back from the phone; false when his answer stands there already. */
    const takeBack = async () => {
      // An interrupted call takes no more commands; its own --desk process was stopped with it, and takes the question back itself.
      if (next.signal.aborted) return true
      const id = isAsked ? await written : ''
      return !id || (await $.process.run([ask, '--withdraw', id])).exitCode === 0
    }

    const desk = next(e)
    try {
      const first = await Promise.race([desk.then(() => undefined), phone.then(answer => answer ?? desk.then(() => undefined))])
      if (first === undefined) {
        // The desk was first, unless the phone's answer stands in the file already: then he was told on the phone that it is taken.
        if (!(await takeBack())) {
          const late = await phone
          if (late !== undefined) return { result: { questions: e.questions, answers: { [q.question]: late } } }
        }
        return desk
      }
      return { result: { questions: e.questions, answers: { [q.question]: first } } }
    } catch (error) {
      await takeBack()
      throw error
    } finally { opened.delete(e.tool_use_id) }
  })
}
