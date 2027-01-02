import { inquiryToken } from "../../../../../modules/work-board/view/inquiry.ts"
import { panelApprovals } from "./approval/panel.ts"
import type { Proof, PressResult } from "../../../../../modules/work-board/panel.ts"
import { randomUUID, createHash } from "node:crypto"
import type { Answer, Query, BoardView, Results } from "../../../../../modules/work-board/panel.ts"
import { environment } from "../../dashboard/board-data/board-data.ts"
import { runOffThread } from "../../dashboard/board-repos/thread.ts"
import { panelActions } from "./runtime-actions.ts"
import type { Outcome } from "../../../../../modules/work-board/panel.ts"
import { runtimeRepos } from "./runtime-repos.ts"
import type { RuntimeSource } from "./runtime-source.ts"

const unavailable = { ok: false, kind: "unavailable" } as const
type Target = { selection?: string; root: string; runs: string[]; owner: string }
type Read = (
  target: Target,
  part: "saved" | "board" | "results",
  signal: AbortSignal,
) => Promise<{ ok: true; data: BoardView | Results } | typeof unavailable | { ok: false; kind: "denied" | "changed" }>

function valid(value: unknown): value is Query {
  if (!value || typeof value !== "object" || Buffer.byteLength(JSON.stringify(value)) > 65536) return false
  const row = value as Query
  if (!(
    (row.cursor === null && row.version === null) ||
    (typeof row.cursor === "string" && /^[1-9]\d{0,14}$/.test(row.cursor) && typeof row.version === "string" && /^[a-f0-9]{64}$/.test(row.version))
  ))
    return false
  return row.part === "list" ? Object.keys(row).length === 3 : (row.part === "saved" || row.part === "board" || row.part === "results") && Object.keys(row).length === 4 && Object.hasOwn(row, "repo")
}

// JSON 문자열 자체를 나눈다. 한 줄이 응답 한도를 넘거나 객체가 많아도 완성한 뒤 한 번만 해석한다.
function chunk(input: Query, data: unknown): Answer {
  const source = JSON.stringify(data)
  const version = createHash("sha256").update(source).digest("hex")
  const start = Number(input.cursor)
  if ((input.version !== null && input.version !== version) || start >= source.length) return { ok: false, kind: "changed" }
  let end = Math.min(start + 512 * 1024, source.length)
  while (Buffer.byteLength(JSON.stringify(source.slice(start, end))) > 1024 * 1024 - 256) end = start + Math.floor((end - start) / 2)
  return { ok: true, version, text: source.slice(start, end), next: end === source.length ? null : String(end) }
}

export function panelReader(repos: ReturnType<typeof runtimeRepos>, read: Read) {
  return async (input: unknown, signal: AbortSignal, root?: string | null, selection?: string): Promise<Answer> => {
    if (!valid(input) || signal.aborted) return unavailable
    if (input.part === "list") {
      const list = await repos.list(signal, root)
      return list.ok ? chunk(input, list.repos) : list
    }
    const { part } = input
    const result = await repos.query(input.repo, (target) => read({ ...(selection ? { selection } : {}), root: target.root, runs: target.runs, owner: target.owner }, part, signal), signal)
    if (!result.ok) return result
    return result.data.ok ? chunk(input, result.data.data) : result.data
  }
}

export function installedPanel(
  notify: (panel: string) => void,
  post: (panel: string, proof: Proof) => void,
  current: () => Promise<boolean> = async () => true,
  workspace?: { root: string | null; id: string | null },
) {
  const thread = new URL("./runtime-thread.mjs", import.meta.url)
  const repos = runtimeRepos(async (signal, hint) => (await runOffThread(thread, 15000, { env: environment(process.cwd()), signal, workerData: { registration: true, hint } })) as RuntimeSource)
  const query = panelReader(repos, async (target, part, signal) => {
    // 선택한 저장소와 호스트가 확인한 로컬 작업 공간이 일치할 때만 예약을 읽는다.
    const workspaceId = part === "board" && workspace?.root === target.root ? workspace.id : undefined
    const reply = (await runOffThread(thread, 24000, { env: environment(target.root), signal, workerData: { panel: true, target: { ...target, workspaceId }, part } })) as Awaited<ReturnType<Read>>
    return reply.ok || reply.kind === "denied" || reply.kind === "changed" ? reply : unavailable
  })
  // 패널 조회의 취소 신호는 이미 접수한 작업에 전달하지 않는다.
  const act = panelActions(
    repos,
    async (target, action) => {
      if (!(await current())) return "denied"
      const result = await runOffThread(thread, 180000, { env: environment(target.root), workerData: { target, action } })
      return typeof result === "string" ? (result as Outcome) : "uncertain"
    },
    notify,
  )
  const approvals = panelApprovals(repos, post, async (target, decision, at, first) => {
    if (!(await current())) return { ok: false }
    const response = (await runOffThread(thread, 60000, { env: environment(target.root), workerData: { target, decision, at, first } })) as PressResult
    return response.ok || response.reason ? response : { ok: false, reason: "승인 결과를 다시 확인해 주세요" }
  })
  const windows = new Map<string, { repo: { key: string; version: string }; selection: string; live: Int32Array }>()
  function clear(panel: string) {
    const old = windows.get(panel)
    if (old) Atomics.store(old.live, 0, 1)
    windows.delete(panel)
  }
  async function read(input: unknown, signal: AbortSignal, root?: string | null, panel = "") {
    if (!valid(input)) return unavailable
    if (input.part === "list") return query(input, signal, root)
    const { repo } = input
    if (!repo || typeof repo.key !== "string" || typeof repo.version !== "string") return unavailable
    let window = windows.get(panel)
    if (!window || window.repo.key !== repo.key || window.repo.version !== repo.version) {
      clear(panel)
      window = { repo, selection: randomUUID(), live: new Int32Array(new SharedArrayBuffer(4)) }
      windows.set(panel, window)
    }
    const response = await query(input, signal, root, window.selection)
    return windows.get(panel) === window ? response : unavailable
  }
  async function inquire(panel: string, input: unknown) {
    const window = windows.get(panel)
    if (!window || !inquiryToken(input)) return false
    const selected = await repos.resolve(window.repo)
    if (!selected.ok || !(await current()) || windows.get(panel) !== window) return false
    const { root } = selected.target
    const { selection, live } = window
    const scope = { root, selection, live, workspaceId: workspace?.root === root ? workspace.id : null }
    return (await runOffThread(thread, 90000, { env: environment(root), workerData: { scope, inquiry: input } })) === true
  }
  return {
    read,
    act,
    inquire,
    clear,
    dispose: () => {
      for (const panel of windows.keys()) clear(panel)
    },
    ...approvals,
  }
}
