// 작업보드가 고를 저장소의 선택 키. 서버 프로세스가 살아있는 동안 이 인스턴스가 키와 구별 번호를 기억한다.
// 화면에는 key, version, label 만 주고, root 와 runs 는 resolve 로 서버 안에서만 꺼낸다.
// 설계: docs/features/board/dashboard-board/design.md 의 「로컬 조회」.
//
// list 는 조회 한 번의 선택지다. 동시에 들어온 list 와 resolve 는 진행 중인 그 조회를 같이 쓰고, 끝난 결과로 다음 요청을 허가하지 않는다.
// 키는 주 체크아웃에 묶인다. 메인이 빠졌다가 돌아오면 새 키를 준다. 한 번 닫은 키는 다시 주지 않는다.
// version 은 살아 있는 Run 구성이다. 구성이 바뀌면 새 version 이고, 예전 version 은 changed 다.
// 조회가 실패하거나 시간을 넘기면 unavailable 이다. 성공했는데 메인이 없으면 빈 배열이다. 둘을 같은 값으로 두지 않는다.
// 호출자가 넘긴 key 와 version 은 표에서만 찾고 경로로 쓰지 않는다.

import { randomBytes } from "node:crypto"
import { basename } from "node:path"

const DEFAULT_TIMEOUT_MS = 15_000

export type BoardRepoChoice = { key: string; version: string; label: string }

export type BoardRepoListResult = { ok: true; repos: BoardRepoChoice[] } | { ok: false; kind: "unavailable" }

export type BoardRepoResolveResult = { ok: true; root: string; runs: string[] } | { ok: false; kind: "missing" | "changed" | "unavailable" }

export type BoardRepos = {
  list(): Promise<BoardRepoListResult>
  resolve(key: string, version: string): Promise<BoardRepoResolveResult>
}

type Incoming = { root: string; label: string; runs: string[] }

type OpenRepo = { key: string; version: string; signature: string; root: string; label: string; runs: string[] }

type Snapshot = { ok: true; choices: BoardRepoChoice[]; byKey: Map<string, { version: string; root: string; runs: string[] }> } | { ok: false }

export function createBoardRepos(source: () => Promise<unknown>, options?: { timeoutMs?: number }): BoardRepos {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs 는 양수다")
  const open = new Map<string, OpenRepo>()
  const retired = new Set<string>()
  const used = new Set<string>()
  const numbers = new Map<string, Map<string, number>>()
  const nextNumber = new Map<string, number>()
  let inflight: Promise<Snapshot> | null = null

  function mint(): string {
    for (;;) {
      const token = randomBytes(16).toString("base64url")
      if (!used.has(token) && !retired.has(token)) {
        used.add(token)
        return token
      }
    }
  }

  function remember(repos: Incoming[]): Snapshot {
    const seen = new Set<string>()
    const next = new Map<string, OpenRepo>()
    for (const repo of repos) {
      if (seen.has(repo.root)) continue
      seen.add(repo.root)
      const runs = [...repo.runs]
      const signature = runs.join("\0")
      const previous = open.get(repo.root)
      const key = previous ? previous.key : mint()
      const version = previous && previous.signature === signature ? previous.version : mint()
      next.set(repo.root, { key, version, signature, root: repo.root, label: repo.label, runs })
    }
    for (const [root, row] of open) {
      if (!next.has(root)) retired.add(row.key)
    }
    open.clear()
    for (const [root, row] of next) open.set(root, row)
    const choices = labelAll(next)
    const byKey = new Map<string, { version: string; root: string; runs: string[] }>()
    for (const row of next.values()) byKey.set(row.key, { version: row.version, root: row.root, runs: [...row.runs] })
    return { ok: true, choices, byKey }
  }

  function labelAll(rows: Map<string, OpenRepo>): BoardRepoChoice[] {
    const groups = new Map<string, OpenRepo[]>()
    for (const row of rows.values()) {
      const list = groups.get(row.label) ?? []
      list.push(row)
      groups.set(row.label, list)
    }
    const labeled = new Map<string, string>()
    for (const [base, group] of groups) {
      if (group.length < 2) {
        labeled.set(group[0].root, base)
        continue
      }
      const assigned = numbers.get(base) ?? new Map<string, number>()
      numbers.set(base, assigned)
      for (const row of group) {
        let number = assigned.get(row.root)
        if (number === undefined) {
          number = nextNumber.get(base) ?? 1
          nextNumber.set(base, number + 1)
          assigned.set(row.root, number)
        }
        labeled.set(row.root, `${base} ${number}`)
      }
    }
    return [...rows.values()].map((row) => ({ key: row.key, version: row.version, label: labeled.get(row.root) ?? row.label }))
  }

  function load(): Promise<Snapshot> {
    if (inflight) return inflight
    let settled = false
    let resolveSnapshot!: (value: Snapshot) => void
    const run = new Promise<Snapshot>((resolve) => {
      resolveSnapshot = resolve
    })
    inflight = run
    const finish = (value: Snapshot) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (inflight === run) inflight = null
      resolveSnapshot(value)
    }
    const timer = setTimeout(() => finish({ ok: false }), timeoutMs)
    source().then(
      (value) => {
        if (settled) return
        try {
          const parsed = parseRepos(value)
          finish(parsed.ok ? remember(parsed.repos) : { ok: false })
        } catch {
          finish({ ok: false })
        }
      },
      () => finish({ ok: false }),
    )
    return run
  }

  return {
    async list() {
      const snapshot = await load()
      if (!snapshot.ok) return { ok: false, kind: "unavailable" }
      return { ok: true, repos: snapshot.choices.map((choice) => ({ ...choice })) }
    },
    async resolve(key, version) {
      const before = await load()
      if (!before.ok) return { ok: false, kind: "unavailable" }
      const first = typeof key === "string" ? before.byKey.get(key) : undefined
      if (!first) return { ok: false, kind: "missing" }
      if (first.version !== version) return { ok: false, kind: "changed" }
      const after = await load()
      if (!after.ok) return { ok: false, kind: "unavailable" }
      const second = after.byKey.get(key)
      if (!second) return { ok: false, kind: "missing" }
      if (second.version !== version) return { ok: false, kind: "changed" }
      return { ok: true, root: second.root, runs: [...second.runs] }
    },
  }
}

function parseRepos(value: unknown): { ok: true; repos: Incoming[] } | { ok: false } {
  if (!value || typeof value !== "object") return { ok: false }
  const body = value as { ok?: unknown; repos?: unknown }
  if (body.ok === false) return { ok: false }
  if (body.ok !== true || !Array.isArray(body.repos)) return { ok: false }
  const repos: Incoming[] = []
  for (const row of body.repos) {
    if (!row || typeof row !== "object") return { ok: false }
    const item = row as { root?: unknown; label?: unknown; runs?: unknown }
    if (typeof item.root !== "string" || !item.root || item.root.includes("\0")) return { ok: false }
    if (typeof item.label !== "string") return { ok: false }
    if (!Array.isArray(item.runs) || item.runs.some((run) => typeof run !== "string" || !run || run.includes("\0"))) return { ok: false }
    if (item.runs.length === 0) continue
    repos.push({ root: item.root, label: displayLabel(item.label, item.root), runs: [...item.runs] })
  }
  return { ok: true, repos }
}

function displayLabel(label: string, root: string): string {
  const trimmed = label.trim()
  if (safeLabel(trimmed) && trimmed !== root) return trimmed
  const base = basename(root)
  return safeLabel(base) && base !== root ? base : "저장소"
}

function safeLabel(label: string): boolean {
  return label !== "" && !label.includes("/") && !label.includes("\\")
}
