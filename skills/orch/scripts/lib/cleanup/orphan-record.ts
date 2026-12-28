// 주인 없는 대상의 판정 기록. 처음 주인이 없어진 시각, 알린 시각, 지울 예정 시각을 둔다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "기록" 이 갖는다.
//   orphans.json          대상마다 한 항목. 형식은 orphans.schema.ts 가 정의한다
//   orphans.lock          루프와 수동 정리가 동시에 쓰지 않게 하는 잠금
//   orphan-history.jsonl  지운 것과, 지울 예정이었다가 주인이 생기거나 바뀐 것. 형식은 orphan-history.schema.ts 가 정의한다

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { realPath, savedText, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import type { OrphanHistory } from "./orphan-history.schema.ts"
import type { KeptCause, Verdict } from "./orphan-judge.ts"
import { parseOrphans, type Entries, type Entry, type OrphanInfo, type Orphans, type TempInfo } from "./orphans.schema.ts"

// 처음 주인이 없어진 때부터 알리고 지울 때까지의 시간
export const GRACE_MS = 24 * 60 * 60 * 1000
// 확인 간격이 이보다 길면 루프가 멈췄던 것으로 보고, 다시 돈 뒤 이 시간이 지나기 전에는 지울 예정으로 적지 않는다
export const STALL_MS = 60 * 60 * 1000

// 판정할 대상 하나. cleanup/steps/orphan-collect.ts 의 Target 에서 뽑는다. saves 는 지우기 전에 보관할 커밋이 있는지다
export type Judged = OrphanInfo & { key: string; verdict: Verdict; fingerprint: string; stuck?: string[]; cause?: KeptCause | null; saves?: boolean; temp?: JudgedTemp; releaseGrace?: "wait" | "skip" }

// 임시 워크트리의 판정. finished 는 생성 기록의 조건이 끝나 유예가 없다는 것이고, busy 는 사용 중인 것을 확인했다는 것이다.
// cut 은 그 워크트리에서 끊기거나 실패한 dispatch 다(TempTimes 의 cut). 읽지 못했으면 null
export type JudgedTemp = TempInfo & { finished: boolean; busy: boolean; cut: string[] | null }

export function updateEntries(before: Entries, targets: readonly Judged[], now: number, cycleMs = 0): { entries: Entries; history: OrphanHistory[] } {
  const entries: Entries = {}
  const history: OrphanHistory[] = []
  const stall = Math.max(STALL_MS, 3 * cycleMs)
  const at = new Date(now).toISOString()
  // 스스로 지우는 버전이 처음 본 때부터 유예를 센다. 그 전에 적힌 지울 예정 시각은 삭제의 근거로 쓰지 않는다
  for (const target of targets) {
    const previous = before[target.key]
    // 같은 자리에서 브랜치를 꺼내거나 놓았으면 다른 대상이다. 시각을 이어 세지 않는다
    let old = previous && (previous.temp === undefined) === (target.temp === undefined) ? previous : undefined
    // 지울 예정 시각이 이미 지났는지 확인할 수 없으면 유예를 다시 센다.
    if (old?.would_delete_at !== undefined && !(Date.parse(old.would_delete_at) <= now)) {
      const { first_seen: _, ...record } = old
      old = {
        ...record,
        auto_since: at,
        resumed_at: record.resumed_at && at,
        would_delete_at: undefined,
        ...(record.temp ? { temp: { ...record.temp, used_at: at } } : { first_seen: at }),
      }
    }
    const { key, verdict, fingerprint, stuck, cause, saves, temp: judgedTemp, releaseGrace, ...info } = target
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
      const { stuck: _, cause: __, would_delete_at: planned, ...rest } = old ?? ({ branch: target.branch, path: target.path } as Partial<Entry>)
      entries[key] = {
        ...rest,
        ...(planned && rest.auto_since && { would_delete_at: planned }),
        ...(temp && { temp: { ...temp, ...(usedAt && { used_at: usedAt }), ...(old?.temp?.ended && { ended: true }), ...(old?.temp?.cut && { cut: old.temp.cut }) } }),
        ...(stuck?.length && { stuck }),
        ...(cause && { cause }),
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
      ...(cause && { cause }),
      fingerprint: fingerprint || (old?.fingerprint ?? ""),
    }
    // 임시 워크트리는 모름이 오래 이어진 것을 알리므로 모름인 확인을 세지 않는다
    const checked = temp && verdict.unknown ? old?.checked_at : at
    if (checked) next.checked_at = checked
    const resumed = stalled ? at : fresh ? undefined : old?.resumed_at
    if (resumed) next.resumed_at = resumed
    // 남은 작업으로 알린 것도 push 하거나 설정을 켜면 바로 지울 대상이 된다. 그때부터 하루를 다시 세어, PR 을 열기 전에 지우지 않는다.
    // 잠깐 사용 중인 것은 남은 작업이 아니라 세던 시각을 이어 둔다
    const saveSince = verdict.kind === "delete" && saves ? (old?.save_since ?? at) : verdict.kind === "keep" ? old?.save_since : undefined
    if (saveSince) next.save_since = saveSince
    // 지울 대상이 됐으면 앞의 알림은 옛것이다. 지우려다 막히면 다시 알린다
    if (old?.notified_at && (!saveSince || old.save_since)) next.notified_at = old.notified_at
    const autoSince = old?.auto_since ?? at
    next.auto_since = autoSince
    const waited = now - Math.max(Date.parse(since), Date.parse(autoSince), saveSince ? Date.parse(saveSince) : 0) >= GRACE_MS
    const early = releaseGrace !== "wait" && !cut.length && (finished || releaseGrace === "skip")
    const due = verdict.kind === "delete" && (early || waited) && (!next.resumed_at || now - Date.parse(next.resumed_at) >= STALL_MS)
    const planned = old?.auto_since && (!saveSince || old.save_since) && (releaseGrace !== "wait" || waited) ? old.would_delete_at : undefined
    if (verdict.kind === "delete" && !changed && planned) next.would_delete_at = planned
    else if (due) next.would_delete_at = at
    if (verdict.kind === "delete" && !changed) {
      if (old?.tried_at) next.tried_at = old.tried_at
      if (old?.blocked) next.blocked = old.blocked
    }
    if (changed || verdict.kind !== "delete") dropped("changed")
    entries[key] = next
  }
  return { entries, history }
}

// 이번 차례에 지워도 되는지. 앞 차례에 지울 예정으로 적은 것이 그대로 이어졌고, 루프가 멈췄다가 다시 돈 뒤 1시간이 지났어야 한다.
// 유예가 없는 임시 워크트리도 한 차례는 지울 예정으로만 두어, 지우기 전에 사람이 볼 수 있게 한다
export function deletable(before: Entry | undefined, next: Entry | undefined, now: number): boolean {
  if (next?.verdict !== "delete" || !next.fingerprint || !next.auto_since || !next.would_delete_at) return false
  if (!before?.auto_since || before.would_delete_at !== next.would_delete_at || before.fingerprint !== next.fingerprint) return false
  return !next.resumed_at || now - Date.parse(next.resumed_at) >= STALL_MS
}

// 읽지 못한 기록을 빈 것으로 덮으면 알린 것을 다시 알리므로 던진다
export function loadOrphans(repo: string): Orphans {
  const text = savedText(stateFile(repo, "orphans.json"))
  return text === null ? { entries: {} } : parseOrphans(JSON.parse(text))
}

export function loadEntries(repo: string): Entries {
  return loadOrphans(repo).entries
}

// 아래 releasedByLoop 이 참일 때 남기는 이유
export const RELEASED = "남김 표시가 풀린 지 하루가 지나지 않았다"

// 빈 셸을 닫는 쪽은 풀린 지 하루를 기다린다. 기록이나 시각을 읽지 못한 경우에도 기다린다.
export function releasedByLoop(repo: string, path: string): boolean {
  return releaseGraceAt(repo, path) !== "none"
}

// 삭제 쪽은 최근에 푼 기록과 파일, 커밋, 사용 여부를 확인해야 유예를 건너뛸 수 있다.
export function releaseGraceAt(repo: string, path: string): "none" | "recent" | "unknown" {
  try {
    const at = loadOrphans(repo).released?.[realPath(path)]
    if (at === undefined) return "none"
    const elapsed = Date.now() - Date.parse(at)
    return !Number.isFinite(elapsed) || elapsed < 0 ? "unknown" : elapsed < GRACE_MS ? "recent" : "none"
  } catch {
    return "unknown"
  }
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
