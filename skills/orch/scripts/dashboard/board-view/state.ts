type Repo = { key: string; version: string; label: string }
export type Activity = "working" | "answering"
type Worker = { name: string; role?: string; status: string; itemId?: string; pr?: number; at?: string; endedAt?: string; activity?: Activity }
export type Item = {
  id: string
  title: string
  status: string
  working?: boolean
  steps: { text: string; state: string; activity?: Activity }[]
  workers: Worker[]
  prs: number[]
  prActivity?: { number: number; activity: Activity }[]
  wait: string[]
}
type Notice = { title: string; body?: string; kind?: "approval" | "decision" | "blocker" }
export type Pull = { number: number; title: string; url: string; state: string; ci: string; review: string; merge: string }
type Data = {
  board: Item[]
  live: { workers: Worker[]; questions: Notice[] }
  approvals: Notice[]
  prs: Pull[]
  cloud: { name: string; status: string; detail?: string }[]
  plan: { href: string | null }
}
export const parts = ["board", "live", "approvals", "prs", "cloud", "plan"] as const
export type Part = keyof Data
type Result<T> = { data?: T; at?: string; partial?: string; warning?: string; loading?: boolean }
export type Board = {
  repos: Repo[]
  selected?: Repo
  message: string
  failed: boolean
  activityCurrent: boolean
  results: { [P in Part]?: Result<Data[P]> }
  copying: boolean
  copied?: string
  manual?: string
}

export function owners(item: Item, live: Worker[] = []) {
  const history = item.workers.filter((w) => w.status === "done" || w.endedAt)
  const current = item.workers.filter((w) => !history.includes(w))
  for (const w of live.filter((w) => w.itemId === item.id)) {
    const i = current.findIndex((row) => row.name === w.name)
    if (i === -1) current.push(w)
    else current[i] = { ...current[i], ...w }
  }
  return { history, current }
}

export function matches(item: Item, query: string, live?: Worker[]) {
  const { history, current } = owners(item, live)
  return [item.title, ...[...history, ...current].map((w) => w.name), ...item.prs.map((n) => " #" + n)].some((s) => s.toLowerCase().includes(query.trim().toLowerCase()))
}

export function createBoardState(draw: (state: Board, reset: boolean) => void, request = fetch, write = (text: string) => navigator.clipboard.writeText(text)) {
  const state: Board = { repos: [], message: "", failed: false, activityCurrent: false, results: {}, copying: false }
  const activityLifetime = 30_000
  let expiry: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<Part | "list", AbortController>()
  let active = false,
    first = true
  let copyEpoch = 0
  const render = (reset = false) => draw(state, reset)

  function clearActivity() {
    clearTimeout(expiry)
    state.activityCurrent = false
  }

  // 요청 객체 자체가 순번이다. 취소를 무시한 응답도 현재 객체와 다르면 버린다.
  function begin(name: Part | "list") {
    pending.get(name)?.abort()
    const controller = new AbortController()
    pending.set(name, controller)
    return { signal: controller.signal, current: () => pending.get(name) === controller }
  }

  function clear(selected?: Repo, message = "", failed = false) {
    copyEpoch++
    clearActivity()
    for (const c of pending.values()) c.abort()
    pending.clear()
    Object.assign(state, { selected, message, failed, results: {}, copied: undefined, manual: undefined })
    render(true)
  }

  async function read(url: string, signal: AbortSignal) {
    const response = await request(url, { signal, headers: { "X-Orch-Board": "1" }, mode: "same-origin", redirect: "error", cache: "no-store" })
    return { status: response.status, body: response.ok ? await response.json() : null }
  }

  function unavailable() {
    state.repos = []
    clear(state.selected, "저장소 목록을 확인할 수 없어요.", true)
  }

  async function refresh(recover = true) {
    if (!active) return
    const token = begin("list")
    try {
      const { body } = await read("/api/board/repos", token.signal)
      if (!token.current()) return
      if (!Array.isArray(body) || body.some((r) => !r || ![r.key, r.version, r.label].every((s) => typeof s === "string" && s))) return unavailable()
      state.repos = body
    } catch {
      if (token.current()) unavailable()
      return
    }
    const previous = state.selected
    const selected = previous ? state.repos.find((r) => r.key === previous.key) : first && state.repos.length === 1 ? state.repos[0] : undefined
    first = false
    if (!selected) {
      const closed = previous ? "선택한 메인 세션이 닫혔어요. " : ""
      clear(undefined, closed + (state.repos.length ? "저장소를 선택해 주세요." : "저장소에서 메인 세션을 열어 주세요."))
      return
    }
    if (previous?.version !== selected.version || state.failed) clear(selected)
    else {
      state.selected = selected
      state.message = ""
    }
    await Promise.all(parts.map((p) => load(p, recover)))
  }

  function fail(part: Part, denied = false) {
    if (denied && part === "board") {
      copyEpoch++
      state.manual = state.copied = undefined
    }
    if (denied || part === "plan") delete state.results[part]
    const result = (state.results[part] ??= {}) as Result<unknown>
    result.loading = false
    result.warning = denied ? "조회 권한이 없어요." : "읽지 못했어요."
    render()
  }

  async function load(part: Part, recover = true) {
    const repo = state.selected
    if (!active || !repo || state.failed) return
    const { key, version } = repo
    const token = begin(part)
    const started = performance.now()
    if (part === "board") clearActivity()
    const result = (state.results[part] ??= {}) as Result<unknown>
    result.loading = true
    render()
    let reply
    try {
      reply = await read("/api/board/view?" + new URLSearchParams({ key, version, part }), token.signal)
    } catch {
      if (token.current()) fail(part)
      return
    }
    if (!token.current() || state.selected?.key !== key || state.selected.version !== version) return
    const { status, body } = reply
    if (status === 404) {
      state.repos = state.repos.filter((r) => r.key !== key)
      clear(undefined, "선택한 메인 세션이 닫혔어요. " + (state.repos.length ? "저장소를 다시 선택해 주세요." : "메인 세션을 열어 주세요."))
      return
    }
    if (status === 409) {
      if (!recover) return unavailable()
      state.repos = []
      clear(repo, "저장소 구성을 다시 확인하고 있어요.")
      return refresh(false)
    }
    if (status === 503) return unavailable()
    if (status === 401 || status === 403) return fail(part, true)
    if (!body || body.key !== key || body.version !== version || body.part !== part) return fail(part, !!body)
    if (body.state === "denied") return fail(part, true)
    if (body.state === "error") return fail(part)
    if (!["ok", "partial"].includes(body.state) || !body.data) return fail(part, true)
    state.results[part] = { data: body.data, at: body.at, partial: body.state === "partial" ? body.message || "일부 자료를 확인하지 못했어요." : undefined }
    if (part === "board") {
      const remaining = activityLifetime - (performance.now() - started)
      const items = state.results.board?.data
      if (remaining > 0 && items?.some((item) => item.working || item.workers.some((worker) => worker.activity))) {
        state.activityCurrent = true
        expiry = setTimeout(() => {
          clearActivity()
          render()
        }, remaining)
      }
    }
    render()
  }

  async function copy(id: string) {
    const repo = state.selected
    const item = state.results.board?.data?.find((row) => row.id === id)
    if (!repo || !item || state.copying) return
    const generation = copyEpoch
    const remaining = item.steps.filter((s) => s.state !== "done").map((s) => "• " + s.text)
    const text = [repo.label + " 작업보드에서 ‘" + item.title + "’ 진행 상황을 확인해 주세요.", ...remaining].join("\n")
    state.copying = true
    state.copied = state.manual = undefined
    render()
    try {
      await write(text)
      if (generation === copyEpoch) state.copied = "확인 요청문을 복사했어요."
    } catch {
      if (generation === copyEpoch) state.manual = text
    } finally {
      state.copying = false
      if (active) render()
    }
  }

  return {
    enter() {
      active = true
      state.message = "저장소를 읽고 있어요."
      render()
      return refresh()
    },
    leave() {
      active = false
      state.repos = []
      clear()
    },
    refresh: () => refresh(),
    renewPlan() {
      delete state.results.plan
      return load("plan")
    },
    retry: (part: Part) => load(part),
    select(key: string) {
      if (!active) return
      const selected = state.repos.find((r) => r.key === key)
      clear(selected, selected ? "" : "저장소를 선택해 주세요.")
      if (selected) return Promise.all(parts.map((p) => load(p)))
    },
    copy,
    dismiss() {
      state.manual = undefined
    },
  }
}
