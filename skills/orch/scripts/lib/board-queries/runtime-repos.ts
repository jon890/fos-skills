import { hash } from "../../core/decisions.ts"
import { randomUUID } from "node:crypto"
import { environment } from "../../dashboard/board-data/board-data.ts"
import { createRepoIndex } from "../../dashboard/board-repos/catalog.ts"
import { runOffThread } from "../../dashboard/board-repos/thread.ts"
import type { RuntimeSource } from "./runtime-source.ts"
import type { Choice, SelectionError } from "../../../../../modules/work-board/selection.ts"

type Source = (signal?: AbortSignal) => Promise<RuntimeSource>
export type RuntimeTarget = { scope: string; root: string; runs: string[]; owner: string; board: string }
type Failure = { ok: false; kind: SelectionError }

async function fresh(signal?: AbortSignal) {
  return (await runOffThread(new URL("./runtime-source.ts", import.meta.url), 15000, { env: environment(process.cwd()), signal })) as RuntimeSource
}

// 한 프로세스에 하나를 둔다. 요청마다 새 스레드에서 등록과 권한을 확인하고 도착 순으로 키를 갱신한다.
export function runtimeRepos(source: Source = fresh, fixedRoot?: string, binding?: { key: string; version: string; target: RuntimeTarget }) {
  const remember = createRepoIndex()
  const approvalScopes = new Map<string, string>()
  let tail = Promise.resolve()

  // 아직 시작하지 않은 조회끼리만 합친다. 자료 수집이 끝난 뒤에는 반드시 새 검사에 들어간다.
  let pending: { signals: Set<AbortSignal | undefined>; result: ReturnType<typeof enqueue> } | undefined

  function snapshot(signal?: AbortSignal, share = false) {
    if (share && pending) {
      pending.signals.add(signal)
      return pending.result
    }
    const signals = new Set([signal])
    const result = enqueue(signals)
    pending = share ? { signals, result } : undefined
    return result
  }

  function enqueue(signals: Set<AbortSignal | undefined>) {
    const next = tail
      .then(async () => {
        if (pending?.signals === signals) pending = undefined
        const controller = new AbortController()
        const cancel = () => {
          if ([...signals].every((signal) => signal?.aborted)) controller.abort()
        }
        cancel()
        if (controller.signal.aborted) return null
        for (const signal of signals) signal?.addEventListener("abort", cancel)
        let read: RuntimeSource
        try {
          read = await source(controller.signal)
        } finally {
          for (const signal of signals) signal?.removeEventListener("abort", cancel)
        }
        if (!read.ok || controller.signal.aborted) return null
        const access = new Map(read.repos.map((row) => [row.root, row.access]))
        // Claude Code는 호출마다 새 프로세스다. 시작 폴더 하나만 노출하고 같은 실체와 구성에서만 이전 호출의 번호를 받는다.
        // 패널의 작업 스레드는 호스트가 대조한 같은 대상과 실행 구성에만 원래 키와 버전을 연결한다.
        if (fixedRoot) {
          const row = read.repos.find((r) => r.root === fixedRoot)
          if (!row) return { choices: [], byKey: new Map<string, { root: string; runs: string[]; version: string }>(), access }
          const key = binding?.key ?? hash([row.root, row.access?.identity])
          const same = binding && binding.target.scope === JSON.stringify(row.access) && JSON.stringify(binding.target.runs) === JSON.stringify(row.runs)
          const version = same ? binding.version : hash([row.access, row.runs])
          return { choices: [{ key, version, label: row.label }], byKey: new Map([[key, { root: row.root, runs: row.runs, version }]]), access }
        }
        const { choices, byKey } = remember(read.repos.map((row) => ({ ...row, identity: JSON.stringify(row.access?.identity), scope: JSON.stringify(row.access) })))
        return { choices, byKey, access }
      })
      .catch(() => null)
    tail = next.then(() => {})
    return next
  }

  async function list(signal?: AbortSignal): Promise<{ ok: true; repos: Choice[] } | Failure> {
    const result = await snapshot(signal)
    if (!result) return { ok: false, kind: "unavailable" }
    const repos = result.choices.map((choice) => {
      const row = result.byKey.get(choice.key)!
      const access = result.access.get(row.root)
      const main = row.runs.length > 0
      if (!access) return { ...choice, main, readable: false, approvalScope: null }
      // 승인 번호는 저장소마다 다시 시작한다. 메인만 바뀌면 같은 초안을 찾는다.
      const storage = JSON.stringify([access.home, access.home === row.root ? access.identity : access.ownerIdentity])
      const approvalScope = approvalScopes.get(storage) ?? randomUUID()
      approvalScopes.set(storage, approvalScope)
      return { ...choice, main, readable: true, approvalScope }
    })
    return { ok: true, repos }
  }

  async function check(
    { key, version }: { key: string; version: string },
    signal?: AbortSignal,
    opened?: { scope: string; run: string } | "receipt",
    share = false,
  ): Promise<{ ok: true; target: RuntimeTarget; sameVersion: boolean } | Failure> {
    const result = await snapshot(signal, share)
    if (!result || signal?.aborted) return { ok: false, kind: "unavailable" }
    const row = result.byKey.get(key)
    if (!row) return { ok: false, kind: "missing" }
    const access = result.access.get(row.root)
    if (!access) return { ok: false, kind: "denied" }
    const scope = JSON.stringify(access)
    if (opened !== "receipt" && (opened ? scope !== opened.scope || row.runs[0] !== opened.run : row.version !== version)) return { ok: false, kind: "changed" }
    const { owner, board } = access
    return { ok: true, sameVersion: row.version === version, target: { scope, root: row.root, runs: [...row.runs], owner, board } }
  }

  // 조회용 콜백에만 경로와 Run을 준다. 작업 중 대상이 바뀌면 자료를 버린다.
  async function query<T>(request: unknown, read: (target: RuntimeTarget) => Promise<T>, signal?: AbortSignal): Promise<{ ok: true; data: T } | Failure> {
    if (
      !request ||
      typeof request !== "object" ||
      Object.keys(request).length !== 2 ||
      !Object.hasOwn(request, "key") ||
      !Object.hasOwn(request, "version") ||
      !("key" in request) ||
      !("version" in request) ||
      typeof request.key !== "string" ||
      typeof request.version !== "string"
    )
      return { ok: false, kind: "missing" }
    const { key, version } = request
    const before = await check({ key, version }, signal, undefined, true)
    if (!before.ok) return before
    try {
      const data = await read(before.target)
      const after = await check({ key, version }, signal, undefined, true)
      return after.ok ? { ok: true, data } : after
    } catch {
      return { ok: false, kind: "unavailable" }
    }
  }
  function resolve(request: { key: string; version: string }, signal?: AbortSignal, opened?: { scope: string; run: string } | "receipt") {
    return check(request, signal, opened)
  }

  return { list, query, resolve }
}
