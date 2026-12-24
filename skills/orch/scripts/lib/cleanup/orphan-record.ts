// 주인 없는 대상의 판정 기록. 처음 주인이 없어진 시각, 알린 시각, 지울 예정 시각을 둔다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "기록" 이 갖는다.
//   orphans.json          대상(워크트리 실경로나 `branch:<이름>`)마다 한 항목
//   orphans.lock          루프와 수동 정리가 동시에 쓰지 않게 하는 잠금
//   orphan-history.jsonl  지운 것과, 지울 예정이었다가 주인이 생기거나 바뀐 것

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { isObject } from "../../core/json.ts"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { savedText, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import type { Verdict } from "./orphan-judge.ts"

// 처음 주인이 없어진 때부터 알리고 지울 때까지의 시간
export const GRACE_MS = 24 * 60 * 60 * 1000
// 확인 간격이 이보다 길면 루프가 멈췄던 것으로 보고, 다시 돈 뒤 이 시간이 지나기 전에는 지울 예정으로 적지 않는다
export const STALL_MS = 60 * 60 * 1000

export type Info = { path: string | null; branch: string; tip: string; ahead: number | null; dirty: number | null; lastCommitAt: string | null; kept: string[]; lost: string[] }

// 판정할 대상 하나. cleanup/steps/orphan-collect.ts 의 Target 에서 뽑는다
export type Judged = Info & { key: string; verdict: Verdict; fingerprint: string }

export type Entry = Partial<Info> & {
  verdict: Verdict["kind"]
  reasons: string[]
  first_seen?: string
  // 모름이 아닌 마지막 확인 시각
  checked_at?: string
  resumed_at?: string
  fingerprint?: string
  notified_at?: string
  would_delete_at?: string
}

export type Entries = Record<string, Entry>

export type History = { at: string; event: "owner" | "changed" | "discarded"; key: string; branch: string; tip: string; reason: string; path?: string | null; ignored?: string[] }

export function updateEntries(before: Entries, targets: readonly Judged[], now: number, cycleMs = 0): { entries: Entries; history: History[] } {
  const entries: Entries = {}
  const history: History[] = []
  const stall = Math.max(STALL_MS, 3 * cycleMs)
  const at = new Date(now).toISOString()
  for (const target of targets) {
    const old = before[target.key]
    const { key, verdict, fingerprint, ...info } = target
    const reason = verdict.reasons.join(", ")
    const dropped = (event: "owner" | "changed") => {
      if (old?.would_delete_at) history.push({ at, event, key, branch: target.branch, tip: target.tip, reason })
    }
    // 주인이나 표시가 확인되면 항목을 지운다. 다시 주인이 없어지면 새로 센다
    if (verdict.kind === "owned" || verdict.kind === "marked") {
      dropped("owner")
      continue
    }
    // 알림 대상이 아닌 모름은 항목을 그대로 두고 이유만 바꾼다. 지울 예정 시각은 남기되 새로 적지 않는다
    if (verdict.kind === "keep" && verdict.unknown) {
      entries[key] = { ...old, ...(old ? {} : { branch: target.branch, path: target.path }), verdict: verdict.kind, reasons: verdict.reasons }
      continue
    }
    // 지문을 읽지 못한 확인은 바뀐 것으로 보지 않고 앞 지문을 둔다
    const changed = fingerprint !== "" && old?.fingerprint !== undefined && old.fingerprint !== "" && old.fingerprint !== fingerprint
    const fresh = !old?.first_seen || changed
    const stalled = !fresh && old.checked_at !== undefined && now - Date.parse(old.checked_at) > stall
    const next: Entry = {
      ...info,
      verdict: verdict.kind,
      reasons: verdict.reasons,
      first_seen: fresh ? at : old.first_seen,
      checked_at: at,
      fingerprint: fingerprint || (old?.fingerprint ?? ""),
    }
    const resumed = stalled ? at : fresh ? undefined : old.resumed_at
    if (resumed) next.resumed_at = resumed
    if (old?.notified_at) next.notified_at = old.notified_at
    const due = verdict.kind === "delete" && now - Date.parse(next.first_seen!) >= GRACE_MS && (!next.resumed_at || now - Date.parse(next.resumed_at) >= STALL_MS)
    if (verdict.kind === "delete" && !changed && old?.would_delete_at) next.would_delete_at = old.would_delete_at
    else if (due) next.would_delete_at = at
    if (changed || verdict.kind !== "delete") dropped("changed")
    entries[key] = next
  }
  return { entries, history }
}

// 읽지 못한 기록을 빈 것으로 덮으면 알린 것을 다시 알리므로 던진다
export function loadEntries(repo: string): Entries {
  const text = savedText(stateFile(repo, "orphans.json"))
  if (text === null) return {}
  const data: unknown = JSON.parse(text)
  if (!isObject(data) || !isObject(data.entries)) throw new Error("주인 없는 대상 기록(orphans.json)의 형식이 다르다")
  return data.entries as Entries
}

export function saveEntries(repo: string, entries: Entries): void {
  saveText(stateFile(repo, "orphans.json"), `${JSON.stringify({ entries }, null, 2)}\n`)
}

export function appendHistory(repo: string, rows: readonly History[]): void {
  if (!rows.length) return
  stateFile(repo, "orphan-history.jsonl").write((path) => {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8")
  })
}

// 잠금을 잡고 work 를 부른다. 다른 실행이 쥐고 있으면 부르지 않고 null 이다
export async function withOrphanLock<T>(repo: string, work: () => Promise<T>): Promise<{ value: T } | null> {
  const lock = stateFile(repo, "orphans.lock")
  if (!(await acquireLock(lock, Date.now()))) return null
  try {
    return { value: await work() }
  } finally {
    releaseLock(lock)
  }
}
