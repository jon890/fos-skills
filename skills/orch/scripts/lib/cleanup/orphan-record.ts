// 주인 없는 대상의 판정 기록. 처음 주인이 없어진 시각, 알린 시각, 지울 예정 시각을 둔다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "기록" 이 갖는다.
//   orphans.json          대상마다 한 항목. 형식은 orphans.schema.ts 가 정의한다
//   orphans.lock          루프와 수동 정리가 동시에 쓰지 않게 하는 잠금
//   orphan-history.jsonl  지운 것과, 지울 예정이었다가 주인이 생기거나 바뀐 것. 형식은 orphan-history.schema.ts 가 정의한다

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { savedText, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import type { OrphanHistory } from "./orphan-history.schema.ts"
import type { Verdict } from "./orphan-judge.ts"
import { parseOrphans, type Entries, type Entry, type OrphanInfo, type Orphans, type TempInfo } from "./orphans.schema.ts"

// 처음 주인이 없어진 때부터 알리고 지울 때까지의 시간
export const GRACE_MS = 24 * 60 * 60 * 1000
// 확인 간격이 이보다 길면 루프가 멈췄던 것으로 보고, 다시 돈 뒤 이 시간이 지나기 전에는 지울 예정으로 적지 않는다
export const STALL_MS = 60 * 60 * 1000

// 판정할 대상 하나. cleanup/steps/orphan-collect.ts 의 Target 에서 뽑는다
export type Judged = OrphanInfo & { key: string; verdict: Verdict; fingerprint: string; stuck?: string[]; temp?: JudgedTemp }

// 임시 워크트리의 판정. finished 는 생성 기록의 조건이 끝나 유예가 없다는 것이고, busy 는 사용 중인 것을 확인했다는 것이다.
// cut 은 그 워크트리에서 끊기거나 실패한 dispatch 다(TempTimes 의 cut). 읽지 못했으면 null
export type JudgedTemp = TempInfo & { finished: boolean; busy: boolean; cut: string[] | null }

export function updateEntries(before: Entries, targets: readonly Judged[], now: number, cycleMs = 0): { entries: Entries; history: OrphanHistory[] } {
  const entries: Entries = {}
  const history: OrphanHistory[] = []
  const stall = Math.max(STALL_MS, 3 * cycleMs)
  const at = new Date(now).toISOString()
  for (const target of targets) {
    const previous = before[target.key]
    // 같은 자리에서 브랜치를 꺼내거나 놓았으면 다른 대상이다. 시각을 이어 세지 않는다
    const old = previous && (previous.temp === undefined) === (target.temp === undefined) ? previous : undefined
    const { key, verdict, fingerprint, stuck, temp: judgedTemp, ...info } = target
    const { finished = false, busy = false, cut: seenCut = null, ...facts } = judgedTemp ?? {}
    const temp = judgedTemp && { ...(facts as TempInfo), unowned_since: old?.temp?.unowned_since ?? at }
    const usedAt = temp ? old?.temp?.used_at : old?.first_seen
    const cut = seenCut ?? old?.temp?.cut ?? []
    const reason = verdict.reasons.join(", ")
    const dropped = (event: "owner" | "changed") => {
      if (previous?.would_delete_at) history.push({ at, event, key, branch: target.branch, tip: target.tip, reason })
    }
    // 주인이나 표시가 확인되면 항목을 지운다. 다시 주인이 없어지면 새로 센다
    if (verdict.kind === "owned" || verdict.kind === "marked") {
      dropped("owner")
      continue
    }
    // 알림 대상이 아닌 모름은 항목을 그대로 두고 이유만 바꾼다. 지울 예정 시각은 남기되 새로 적지 않는다
    // 임시 워크트리는 사용 중인 것이 확인됐으면 다른 조건이 모름이어도 쓴 것으로 적는다
    if (verdict.kind === "keep" && verdict.unknown && !busy) {
      const { stuck: _, ...rest } = old ?? { branch: target.branch, path: target.path }
      entries[key] = {
        ...rest,
        ...(temp && { temp: { ...temp, ...(usedAt && { used_at: usedAt }), ...(old?.temp?.ended && { ended: true }), ...(old?.temp?.cut && { cut: old.temp.cut }) } }),
        ...(stuck?.length && { stuck }),
        verdict: verdict.kind,
        reasons: verdict.reasons,
      }
      continue
    }
    // 지문을 읽지 못한 확인은 바뀐 것으로 보지 않고 앞 지문을 둔다
    const edited = fingerprint !== "" && old?.fingerprint !== undefined && old.fingerprint !== "" && old.fingerprint !== fingerprint
    // 끝난 dispatch 를 확인 사이에 이어 띄웠다가 그것이 끊겼으면 쓴 것이다. 유예 없이 적은 지울 예정도 거둔다
    const ended = finished || (verdict.unknown && old?.temp?.ended === true)
    // 끊긴 dispatch 를 처음 봤으면 곧 이어 띄울 수 있다. 생성 기록의 조건이 끝났어도 그때부터 하루를 기다린다
    const cutNow = old !== undefined && cut.some((id) => !old.temp?.cut?.includes(id))
    const changed = edited || cutNow || (old?.temp?.ended === true && !ended)
    const fresh = !usedAt || changed || busy
    const since = fresh ? at : usedAt
    const stalled = !fresh && old?.checked_at !== undefined && now - Date.parse(old.checked_at) > stall
    const next: Entry = {
      ...info,
      verdict: verdict.kind,
      reasons: verdict.reasons,
      ...(temp ? { temp: { ...temp, used_at: since, ...(ended && { ended: true as const }), ...(cut.length && { cut }) } } : { first_seen: since }),
      ...(stuck?.length && { stuck }),
      fingerprint: fingerprint || (old?.fingerprint ?? ""),
    }
    // 임시 워크트리는 모름이 오래 이어진 것을 알리므로 모름인 확인을 세지 않는다
    const checked = temp && verdict.unknown ? old?.checked_at : at
    if (checked) next.checked_at = checked
    const resumed = stalled ? at : fresh ? undefined : old?.resumed_at
    if (resumed) next.resumed_at = resumed
    if (old?.notified_at) next.notified_at = old.notified_at
    const due = verdict.kind === "delete" && ((finished && !cut.length) || now - Date.parse(since) >= GRACE_MS) && (!next.resumed_at || now - Date.parse(next.resumed_at) >= STALL_MS)
    if (verdict.kind === "delete" && !changed && old?.would_delete_at) next.would_delete_at = old.would_delete_at
    else if (due) next.would_delete_at = at
    if (changed || verdict.kind !== "delete") dropped("changed")
    entries[key] = next
  }
  return { entries, history }
}

// 읽지 못한 기록을 빈 것으로 덮으면 알린 것을 다시 알리므로 던진다
export function loadOrphans(repo: string): Orphans {
  const text = savedText(stateFile(repo, "orphans.json"))
  return text === null ? { entries: {} } : parseOrphans(JSON.parse(text))
}

export function loadEntries(repo: string): Entries {
  return loadOrphans(repo).entries
}

// 항목 옆의 다른 칸(임시 워크트리를 알린 시각)은 patch 로 준 것만 바꾸고 남긴다
export function saveEntries(repo: string, entries: Entries, patch: Omit<Orphans, "entries"> = {}): void {
  const data: Orphans = { ...loadOrphans(repo), ...patch, entries }
  saveText(stateFile(repo, "orphans.json"), `${JSON.stringify(data, null, 2)}\n`)
}

export function appendHistory(repo: string, rows: readonly OrphanHistory[]): void {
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
