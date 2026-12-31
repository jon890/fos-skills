// 항목의 worktree 와 이름이 같은 worker 를 찾는다.
export function workerFor(item, workers) {
  if (!item || !item.worktree || !Array.isArray(workers)) return null
  return workers.find((worker) => worker.worktree === item.worktree) || null
}

// 어느 항목에도 붙지 않은 worker 만 고른다. 붙은 것은 done 이 아닌 항목의 worktree 와, 모든 항목(done 포함)의 작업 중 줄의 dispatch·worktree 다.
// 끝난 줄의 dispatch 도 붙은 것이다. 일을 마쳤는데 Orca 에 dispatch 가 열린 채 남은 worker 를 새 worker 로 보이지 않는다
export function unmappedWorkers(items, workers) {
  if (!Array.isArray(workers)) return workers
  const claimed = new Set(items.filter((item) => item.status !== "done" && item.worktree).map((item) => item.worktree))
  const dispatches = new Set()
  for (const item of items) {
    if (!Array.isArray(item.workers)) continue
    for (const row of item.workers) {
      if (!row || typeof row !== "object" || !["working", "done"].includes(row.status)) continue
      if (row.worktree && row.status === "working") claimed.add(row.worktree)
      if (row.dispatch) dispatches.add(row.dispatch)
    }
  }
  return workers.filter((worker) => !claimed.has(worker.worktree) && !dispatches.has(worker.id))
}

// 항목 아래에 그릴 worker 줄들(at 순). workers 칸이 있으면 줄마다 Orca 의 살아 있는 worker 를 dispatch, 없으면 워크트리로 맞춰 live 에 붙인다(없으면 null).
// 칸이 없는 옛 항목은 worktree 칸의 worker 가 살아 있을 때만 줄 하나(legacy)를 만든다. 그래서 worker 가 없으면 지금처럼 idleView 를 그린다
export function workerRowsFor(item, workers) {
  if (!item) return []
  const list = Array.isArray(workers) ? workers : []
  if (Array.isArray(item.workers)) {
    return item.workers
      .filter((row) => row && typeof row === "object" && typeof row.worktree === "string")
      .map((row, index) => ({ row, index }))
      .sort((a, b) => String(a.row.at || "").localeCompare(String(b.row.at || "")) || a.index - b.index)
      .map(({ row }) => ({
        ...row,
        live: (row.dispatch && list.find((worker) => worker.id === row.dispatch)) || list.find((worker) => worker.worktree === row.worktree) || null,
      }))
  }
  const live = workerFor(item, workers)
  return live ? [{ role: "impl", worktree: item.worktree, status: "working", live, legacy: true }] : []
}

export function boardItemStatus(item, cloudRows) {
  return cloudRows.has(item) ? "doing" : item.status
}

// 질문이나 승인 조회가 불완전하면 실제 작업인지 답을 기다리는 중인지 알 수 없다.
// 이미 확인한 입력 대기 상태와 이력 대조에 쓰는 식별자는 유지한다.
export function observedWorkers<T extends { activity?: string; host?: string; terminal: string }>(workers: readonly T[], confirmed: boolean) {
  return workers.map((worker) => (worker.activity === "working" && (!confirmed || !worker.host || !worker.terminal) ? { ...worker, activity: undefined } : worker))
}
