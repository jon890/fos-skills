// 작업보드가 고를 저장소의 선택 키. 서버 프로세스가 살아있는 동안 이 인스턴스가 키와 구별 번호를 기억한다.
// 화면에는 key, version, label 만 주고, root 와 runs 는 resolve 로 서버 안에서만 꺼낸다.
// 설계: docs/features/board/dashboard-board/design.md 의 「로컬 조회」.
//
// list 와 resolve 는 최신 목록을 한 번만 읽는다. 화면은 자기 조회 앞뒤로 resolve 를 부르므로, resolve 가 다시 읽으면 같은 선택이 목록을 두 번 읽는다.
// 동시에 들어온 list 와 resolve 는 진행 중인 그 조회를 같이 쓰고, 끝난 결과로 다음 요청을 허가하지 않는다.
// 키는 주 체크아웃에 묶인다. 메인이 빠졌다가 돌아오면 새 키를 준다. 한 번 닫은 키는 다시 주지 않는다.
// version 은 살아 있는 Run 구성이다. 구성이 바뀌면 새 version 이고, 예전 version 은 changed 다.
// 조회가 실패하거나 시간을 넘기면 unavailable 이다. 성공했는데 메인이 없으면 빈 배열이다. 둘을 같은 값으로 두지 않는다.
// 호출자가 넘긴 key 와 version 은 표에서만 찾고 경로로 쓰지 않는다.
// 표시명에 경로나 Run, 터미널, 작업 식별자가 있으면 폴더 이름을 쓰고, 그것도 아니면 저장소다.
// 같은 표시명이 둘 이상이면 번호를 붙인다. 이미 있는 이름과 겹치는 번호는 건너뛰고, 한 번 준 번호는 순서가 바뀌어도 같은 저장소에 남는다.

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

type Incoming = { identity?: string; scope?: string; root: string; label: string; runs: string[] }

type OpenRepo = { identity?: string; key: string; version: string; signature: string; root: string; label: string; runs: string[] }

type Snapshot = { ok: true; choices: BoardRepoChoice[]; byKey: Map<string, { version: string; root: string; runs: string[] }> } | { ok: false }

// 웹과 패널은 각자 목록을 걸러 별도 인스턴스에 넘긴다. scope는 조회 쪽에서만 아는 대상 정보다.
export function createRepoIndex() {
  const open = new Map<string, OpenRepo>()
  const retired = new Set<string>()
  const used = new Set<string>()
  const numbers = new Map<string, Map<string, number>>()
  const nextNumber = new Map<string, number>()

  function mint(): string {
    for (;;) {
      const token = randomBytes(16).toString("base64url")
      if (!used.has(token) && !retired.has(token)) {
        used.add(token)
        return token
      }
    }
  }

  function remember(repos: Incoming[], selected = false) {
    const seen = new Set<string>()
    const next = new Map<string, OpenRepo>()
    for (const repo of repos) {
      if (seen.has(repo.root)) continue
      seen.add(repo.root)
      const runs = [...repo.runs]
      const signature = JSON.stringify([repo.scope, runs])
      const previous = open.get(repo.root)
      const identity = repo.identity ?? previous?.identity
      const key = previous && previous.identity === identity ? previous.key : mint()
      const version = previous && previous.key === key && previous.signature === signature ? previous.version : mint()
      next.set(repo.root, { identity, key, version, signature, root: repo.root, label: displayLabel(repo.label, repo.root), runs })
    }
    // 한 곳만 확인한 응답은 다른 키를 폐기하지 않는다. 반환값에는 이번에 읽은 행만 넣는다.
    if (!selected) {
      for (const [root, row] of open) {
        if (!next.has(root)) retired.add(row.key)
      }
      open.clear()
    }
    for (const [root, row] of next) open.set(root, row)
    const choices = selected ? [] : labelAll(next)
    const byKey = new Map<string, { version: string; root: string; runs: string[] }>()
    for (const row of next.values()) byKey.set(row.key, { version: row.version, root: row.root, runs: [...row.runs] })
    return { ok: true as const, choices, byKey }
  }

  function labelAll(rows: Map<string, OpenRepo>): BoardRepoChoice[] {
    const groups = new Map<string, OpenRepo[]>()
    for (const row of rows.values()) {
      const list = groups.get(row.label) ?? []
      list.push(row)
      groups.set(row.label, list)
    }
    const reserved = new Set<string>(groups.keys())
    const labeled = new Map<string, string>()
    for (const [base, group] of groups) {
      if (group.length < 2) {
        labeled.set(group[0].root, base)
        continue
      }
      const assigned = numbers.get(base) ?? new Map<string, number>()
      numbers.set(base, assigned)
      const taken = new Set<number>()
      for (const row of group) {
        const held = assigned.get(row.root)
        if (held !== undefined) taken.add(held)
      }
      for (const row of group) {
        const held = assigned.get(row.root)
        const heldLabel = held === undefined ? undefined : `${base} ${held}`
        if (held !== undefined && heldLabel !== undefined && !reserved.has(heldLabel)) {
          labeled.set(row.root, heldLabel)
          reserved.add(heldLabel)
          continue
        }
        let cursor = nextNumber.get(base) ?? 1
        while (reserved.has(`${base} ${cursor}`) || taken.has(cursor)) cursor += 1
        assigned.set(row.root, cursor)
        taken.add(cursor)
        const chosen = `${base} ${cursor}`
        labeled.set(row.root, chosen)
        reserved.add(chosen)
        const floor = nextNumber.get(base) ?? 1
        if (cursor + 1 > floor) nextNumber.set(base, cursor + 1)
      }
    }
    return [...rows.values()].map((row) => ({ key: row.key, version: row.version, label: labeled.get(row.root) ?? row.label }))
  }

  return remember
}

export function createBoardRepos(source: () => Promise<unknown>, options?: { timeoutMs?: number }): BoardRepos {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs 는 양수다")
  const remember = createRepoIndex()
  let inflight: Promise<Snapshot> | null = null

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
      const snapshot = await load()
      if (!snapshot.ok) return { ok: false, kind: "unavailable" }
      const row = typeof key === "string" ? snapshot.byKey.get(key) : undefined
      if (!row) return { ok: false, kind: "missing" }
      if (row.version !== version) return { ok: false, kind: "changed" }
      return { ok: true, root: row.root, runs: [...row.runs] }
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
    repos.push({ root: item.root, label: item.label, runs: [...item.runs] })
  }
  return { ok: true, repos }
}

function displayLabel(label: string, root: string): string {
  const trimmed = label.trim()
  if (safeLabel(trimmed) && trimmed !== root) return trimmed
  const base = basename(root)
  return safeLabel(base) && base !== root ? base : "저장소"
}

// 경로 구분자나 Run, 터미널, 작업 식별자가 들어 있으면 화면 이름으로 쓰지 않는다.
const INTERNAL_ID = /(?:term|run|ctx)_[\da-f]{8}/i

function safeLabel(label: string): boolean {
  return label !== "" && !label.includes("/") && !label.includes("\\") && !INTERNAL_ID.test(label)
}
