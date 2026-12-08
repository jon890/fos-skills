type Worker = { id?: string; worktree: string; terminal: string; host?: string; activity?: string }
type Terminal = { host: string; handle: string; lastOutputAt: number | null }
type WorkerRow = { status: string; dispatch?: string | null; worktree: string; at?: string; 'feature-steps'?: string; 'todo-steps'?: string }
type Step = { number?: number | null; state: string; counted: boolean }
type WorkerActivity = { working: boolean; answering: boolean; terminal: Terminal | undefined; relativeTime: string }

function assignedWorker(row: WorkerRow, workers: readonly Worker[]): Worker | undefined {
  if (row.dispatch) return workers.find((worker) => worker.id === row.dispatch)
  const sameTree = workers.filter((worker) => worker.worktree === row.worktree)
  return sameTree.length === 1 ? sameTree[0] : undefined
}

function assignedStep(row: WorkerRow, steps: readonly Step[]): number | undefined {
  const feature = (row['feature-steps'] || '').split(',')
  const todo = (row['todo-steps'] || '').split(',').map((pair) => pair.split('=')[1] || '')
  const numbers = new Set([...feature, ...todo].filter((n) => /^[1-9]\d*$/.test(n)).map(Number))
  const candidates = steps.flatMap((step, index) => step.counted && step.state !== 'done' && numbers.has(step.number ?? 0) ? [index] : [])
  return candidates.length === 1 ? candidates[0] : undefined
}

export function answeringDispatches(
  run: string,
  questions: ReadonlyMap<string, string>,
  asking: readonly string[],
  approvals: readonly { id: string; run?: string }[],
): Set<string> {
  const answering = new Set(asking)
  for (const approval of approvals) {
    if (approval.run !== run || !approval.id.startsWith('decision-')) continue
    const dispatch = questions.get(approval.id.slice('decision-'.length))
    if (dispatch) answering.add(dispatch)
  }
  return answering
}

function relativeOutput(at: number | null | undefined, assignedAt: string | undefined, now: number): string {
  if (at == null || at > now || (assignedAt && !(at >= Date.parse(assignedAt)))) return ''
  const minutes = Math.floor((now - at) / 60000)
  if (minutes === 0) return '방금 전'
  if (minutes < 60) return `${minutes}분 전`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}시간 전`
  return `${Math.floor(minutes / 1440)}일 전`
}

export function boardActivity(
  rows: readonly WorkerRow[],
  steps: readonly Step[],
  input: {
    workers: readonly Worker[]
    terminals: readonly Terminal[]
    answering: ReadonlySet<string> | null
    gateWaits: ReadonlySet<string> | null
    now: number
  },
) {
  const byWorker = new Map<WorkerRow, WorkerActivity>()
  const byStep = new Map<number, { workers: Map<Worker, WorkerActivity>; answering: boolean }>()
  for (const row of rows) {
    if (row.status !== 'working') continue
    const worker = assignedWorker(row, input.workers)
    if (!worker) continue
    const terminal = input.terminals.find((t) => t.host === worker.host && t.handle === worker.terminal)
    const answering = (worker.id !== undefined && input.answering?.has(worker.id) === true) ||
      worker.activity === 'needs-input' || worker.activity === 'needs-you' || worker.activity === 'permission'
    const gateKnown = worker.host !== 'local' || input.gateWaits !== null
    const gateWaiting = worker.host === 'local' && input.gateWaits?.has(worker.terminal)
    const working = !answering && input.answering !== null && gateKnown && !gateWaiting && worker.activity === 'working'
    const activity = { working, answering, terminal, relativeTime: relativeOutput(terminal?.lastOutputAt, row.at, input.now) }
    byWorker.set(row, activity)
    if (!working && !answering) continue
    const index = assignedStep(row, steps)
    if (index === undefined) continue
    const step = byStep.get(index) || { workers: new Map<Worker, WorkerActivity>(), answering: false }
    if (working) step.workers.set(worker, activity)
    step.answering ||= answering
    byStep.set(index, step)
  }
  return {
    active: [...byWorker.values()].some((value) => value.working),
    workers: byWorker,
    steps: new Map([...byStep].map(([index, step]) => [index, {
      working: step.workers.size > 0,
      answering: step.answering,
      terminal: step.workers.size === 1 ? step.workers.values().next().value?.terminal : undefined,
    }])),
  }
}
