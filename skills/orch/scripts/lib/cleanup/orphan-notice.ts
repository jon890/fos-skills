// 주인 없이 남은 것을 주 Run 에 ORPHAN-KEPT 하나로 모아 알린다. 유예가 지난 알림 대상과 지우려다 막힌 것만, 한 번만 알린다.
// 보내기에 성공했을 때만 알린 시각을 적어, 실패하면 다음 틱이 다시 보낸다. Run 이 없으면 보내지도 적지도 않는다.
// 루프가 꺼진 다른 저장소의 것은 대상마다 받을 Run 을 골라 Run 마다 하나로 모은다(sendOtherRepoNotice).
// 임시 워크트리는 TEMP-WORKTREE-KEPT 로 따로 알린다. 남긴 것 모두를 저장소마다 하루 한 번 Run 하나에 보내고, 지우거나 치울 때까지 날마다 되풀이한다.
// 저절로 풀리지 않는 남김 표시(조건이 없거나 조건의 PR 이 머지하지 않고 닫힌 것)는 표시한 지 7일이 지나면 같은 알림에 한 묶음으로 한 번만 넣는다. 조건 없는 표시의 이유에 적힌 이 저장소의 PR 이 모두 끝났으면 7일을 기다리지 않는다. 조건이 차서 푼 표시도 같은 알림에 넣는다.
// 하루에 한 번, 스스로 지운 수와 남긴 수를 까닭마다 센 한 줄(하루 셈)을 같은 알림에 넣는다. 남긴 임시 워크트리가 없으면 지운 것이 있거나 남긴 것이 늘었을 때만 보낸다.

import { existsSync } from "node:fs"
import { orchWord } from "../commands.ts"
import { findReceivingMain } from "../coordinator/main-coordinator.ts"
import { legacyOwned } from "../coordinator/main-guard.ts"
import { sendNotice } from "../coordinator/run-notice.ts"
import { realPath } from "../fs.ts"
import { allLaunches } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { oneLine } from "../output.ts"
import { shQuote } from "../py.ts"
import { stateFile } from "../state-layout.ts"
import { brokenOwnerRecords } from "./owner-records.ts"
import { hasTag, markDue, reasonOf } from "./keep-until.ts"
import type { KeptCause, KeptWhy } from "./orphan-judge.ts"
import { GRACE_MS, loadOrphans, saveEntries, withOrphanLock } from "./orphan-record.ts"
import { aliveRuns, memo, ReceiverUnknown, recordedMain, registeredMain, sendRemovedNotice } from "./orphan-removed.ts"
import { loopPresent } from "./orphan-repos.ts"
import type { Entries, Entry, KeptMark, Orphans, RemovedCause } from "./orphans.schema.ts"

// 알림 하나에 이름을 적는 무시 파일 수
const NAMES_SHOWN = 10

// unread 는 읽지 못한 주인 기록이 있다는 뜻이다. 살아 있는 worker 의 것일 수 있어 버리는 명령을 뺀다
export function orphanItem(repo: string, key: string, entry: Entry, unread = false): string {
  const branch = entry.branch ?? key.replace(/^branch:/, "")
  const where = entry.path ? `${entry.path} (브랜치 ${branch})` : `브랜치 ${branch} (워크트리 없음)`
  const kept = entry.kept ?? []
  const facts = [
    `앞선 커밋 ${entry.ahead ?? "?"}개`,
    ...(entry.path ? [`커밋 안 된 파일 ${entry.dirty ?? "?"}개`] : []),
    `마지막 커밋 ${entry.lastCommitAt ?? "알 수 없음"}`,
    ...(kept.length ? [`남길 무시 파일 ${kept.slice(0, NAMES_SHOWN).join(", ")}${kept.length > NAMES_SHOWN ? ` 밖 ${kept.length - NAMES_SHOWN}개` : ""}`] : []),
  ]
  const lost = entry.lost?.[0]
  const resume = lost ? `${orchWord()} worker resume --dispatch ${lost} --repo ${shQuote(repo)}` : null
  // 폴더가 지워진 워크트리는 그 등록을 지우고 같은 자리에 다시 만들어야 이어 갈 수 있고, 버릴 때는 브랜치 이름을 준다.
  // prune 은 옮긴 저장소에서 git worktree repair 로 살릴 다른 등록까지 지우므로 쓰지 않는다.
  // 알린 뒤 그 저장소의 루프가 켜지면 prune 으로 등록이 먼저 지워진다. 그때도 다음 명령으로 넘어가게 한다
  const gone = entry.path && !existsSync(entry.path) ? entry.path : null
  const unregister = gone ? `{ git -C ${shQuote(repo)} worktree remove ${shQuote(gone)} || true; } && ` : ""
  const restore = `git -C ${shQuote(repo)} worktree add ${gone ? shQuote(gone) : "<폴더>"} ${shQuote(branch)}`
  const carryOn = gone
    ? `${unregister}${restore}${resume ? ` && ${resume}` : ""}`
    : (resume ?? (entry.path ? `${orchWord()} worker launch --worktree ${shQuote(entry.path)} --repo ${shQuote(repo)} <지시서>` : restore))
  return [
    `- ${where}: ${facts.join(", ")}`,
    `  이유: ${[...entry.reasons, ...(entry.blocked ? [`지우려다 막혔다: ${entry.blocked}`] : [])].join(", ")}`,
    `  이어 가기: ${carryOn}`,
    ...(unread ? [] : [`  버리기: ${unregister}${orchWord()} cleanup discard ${shQuote(gone ? branch : (entry.path ?? branch))} --repo ${shQuote(repo)}`]),
  ].join("\n")
}

function dueEntries(entries: Entries, now: number): [string, Entry][] {
  return Object.entries(entries).filter(
    ([, entry]) => !entry.temp && (entry.verdict === "notify" || entry.blocked) && !entry.notified_at && entry.first_seen && now - Date.parse(entry.first_seen) >= GRACE_MS,
  )
}

function noticeText(repo: string, due: readonly [string, Entry][]): string {
  const unread = brokenOwnerRecords(repo).length > 0
  return [`주인 없이 남은 워크트리와 브랜치 ${due.length}개가 24시간 넘게 남아 있다.`, ...due.map(([key, entry]) => orphanItem(repo, key, entry, unread))].join("\n")
}

// 읽지 못한 주인 기록 때문에 이 저장소에서 지우지 않는다는 글. 모두 읽었거나 하루가 지나지 않았으면 null 이다.
// 읽지 못한 기록이 살아 있는 worker 의 것일 수 있어 버리는 명령은 적지 않는다
function recordsNotice(repo: string, { records_notified_at }: Orphans, now: number): string | null {
  if (!daysPast(records_notified_at, now, TEMP_NOTICE_MS)) return null
  const broken = brokenOwnerRecords(repo)
  if (!broken.length) return null
  return [
    "worker 의 기록을 읽지 못해 이 저장소의 워크트리와 주인 없는 브랜치를 스스로 지우지 않는다. 살아 있는 worker 의 자리를 가릴 수 없다.",
    ...broken.map((path) => `- ${path}`),
    "내용을 되살리거나, 그 worker 가 끝났으면 파일을 치운다.",
  ].join("\n")
}

// 한 저장소의 임시 워크트리를 다시 알릴 때까지의 시간
const TEMP_NOTICE_MS = 24 * 60 * 60 * 1000

const daysPast = (since: string | undefined, now: number, ms: number): boolean => since === undefined || !(now - Date.parse(since) < ms)

// 하루가 지나도록 남긴 임시 워크트리인지. 유예만 기다리는 것과 지울 예정인 것은 빼고, 지우려다 막힌 것은 넣는다.
// 확인하지 못한 것은 마지막으로 확인한 때부터 하루를 센다. 조회가 한 번 실패했다고 모두 알리지 않으려는 것이다. orch doctor 도 부른다
export function tempKept(entry: Entry, now: number): boolean {
  if (!entry.temp || !(entry.temp.why || entry.blocked) || !daysPast(entry.temp.unowned_since, now, GRACE_MS)) return false
  return entry.temp.why !== "unsure" || daysPast(entry.checked_at ?? entry.temp.unowned_since, now, GRACE_MS)
}

const WHY_TITLE: Record<KeptWhy | "blocked", string> = {
  work: "남은 작업이 있다",
  outside: "orch 전용 폴더 밖이라 스스로 지우지 않는다",
  busy: "사용 중이다",
  unsure: "하루 넘게 확인하지 못했다",
  blocked: "지우려다 막혔다",
}

function tempItem(repo: string, path: string, entry: Entry, unread: boolean): string {
  const { run, reason, left, rest } = entry.temp!
  const made = [...(run ? [`만든 Run ${run}`] : []), ...(reason ? [`용도 ${reason}`] : [])]
  const commits = [...left.map((sha) => sha.slice(0, 12)), ...(rest ? [`확인하지 않은 커밋 ${rest}개`] : [])]
  const target = `${shQuote(path)} --repo ${shQuote(repo)}`
  return [
    `- ${path}${made.length ? `: ${made.join(", ")}` : ""}`,
    `  이유: ${[...entry.reasons, ...(entry.blocked ? [entry.blocked] : [])].join(", ")}`,
    ...(commits.length ? [`  원격에 없는 커밋: ${commits.join(", ")}`] : []),
    ...(unread ? [] : [`  버리기: ${orchWord()} cleanup discard ${target}`]),
    `  남기기: ${orchWord()} cleanup keep ${target} --reason <이유> --until <조건>`,
  ].join("\n")
}

type Part = { text: string; count: number }

// 남긴 임시 워크트리의 글과 수. 없으면 null 이다
function tempNotice(repo: string, { entries }: Orphans, now: number): Part | null {
  const kept = Object.entries(entries).filter(([, entry]) => tempKept(entry, now))
  if (!kept.length) return null
  const unread = brokenOwnerRecords(repo).length > 0
  const groups = (Object.keys(WHY_TITLE) as (keyof typeof WHY_TITLE)[]).flatMap((why) => {
    const items = kept.filter(([, entry]) => (entry.temp!.why ?? "blocked") === why)
    return items.length ? [`[${WHY_TITLE[why]}]`, ...items.map(([key, entry]) => tempItem(repo, entry.path ?? key, entry, unread))] : []
  })
  return { text: [`임시 워크트리 ${kept.length}개를 하루 넘게 지우지 못하고 남겼다.`, ...groups].join("\n"), count: kept.length }
}

// 저절로 풀리지 않는 표시 하나의 글. 표시한 이유는 그대로 다시 쓸 수 있게 명령에 넣는다
function markItem(repo: string, path: string, mark: KeptMark): string[] {
  const reason = reasonOf(mark.lock).trim()
  const place = `--release ${shQuote(path)} --repo ${shQuote(repo)}`
  return [
    `- ${path}: ${oneLine(mark.lock) || "(이유 없음)"}`,
    `  까닭: ${mark.ended ? `이유에 적힌 PR 이 끝났다(${mark.ended}). ` : ""}${mark.stuck}. 표시한 때 ${mark.since}`,
    `  조건 붙이기: ${orchWord()} cleanup keep ${place} --reason ${reason && !hasTag(reason) ? shQuote(oneLine(reason)) : "<이유>"} --until <조건>`,
    `  풀기: ${orchWord()} cleanup keep ${place}`,
  ]
}

// 조건이 차서 푼 표시와, 이유의 PR 이 끝났거나 저절로 풀리지 않는 채 7일이 지난 표시의 글과 수. 없으면 null 이다
function marksNotice(repo: string, { marks = {}, unmarked = [] }: Orphans, now: number): Part | null {
  const due = Object.entries(marks).filter(([, mark]) => markDue(mark, now))
  const ended = due.filter(([, mark]) => mark.ended)
  const old = due.filter(([, mark]) => !mark.ended)
  const lines = [
    ...(unmarked.length ? [`조건이 차서 남김 표시 ${unmarked.length}개를 풀었다. 그 워크트리는 푼 때부터 하루가 지나면 자동 삭제 규칙을 따른다. 더 남기려면 다시 표시한다.`] : []),
    ...unmarked.map(({ path, reason, until }) => `- ${path}: ${until} (표시한 이유: ${oneLine(reason)})`),
    ...(ended.length ? [`이유에 적힌 PR 이 모두 끝난 남김 표시 ${ended.length}개가 남아 있다. 이유만 보고 스스로 풀지 않는다. 이 표시들은 다시 알리지 않는다.`] : []),
    ...ended.flatMap(([path, mark]) => markItem(repo, path, mark)),
    ...(old.length ? [`저절로 풀리지 않는 남김 표시 ${old.length}개가 7일 넘게 남아 있다. 이유에 적힌 PR 이 끝날 때 말고는 다시 알리지 않는다.`] : []),
    ...old.flatMap(([path, mark]) => markItem(repo, path, mark)),
  ]
  return lines.length ? { text: lines.join("\n"), count: due.length + unmarked.length } : null
}

// 알린 뒤의 marks 와 unmarked 칸
function marksSent({ marks = {} }: Orphans, now: number): Pick<Orphans, "marks" | "unmarked"> {
  const at = new Date(now).toISOString()
  return {
    marks: Object.fromEntries(Object.entries(marks).map(([path, mark]) => [path, markDue(mark, now) ? { ...mark, notified_at: at, ...(mark.ended && { ended_notified_at: at }) } : mark])),
    unmarked: undefined,
  }
}

const KEPT_TITLE: Record<KeptCause | "blocked", string> = {
  changes: "고친 파일",
  commits: "이 컴퓨터에만 있는 커밋",
  work: "그 밖의 남은 작업",
  outside: "전용 폴더 밖",
  busy: "사용 중",
  unsure: "확인하지 못함",
  blocked: "지우려다 막힘",
}
const REMOVED_TITLE: Record<RemovedCause, string> = { base: "기준 브랜치에 있던 커밋", remote: "원격에 있던 커밋", local: "이 컴퓨터에만 있어 보관한 커밋" }
// 알림 하나에 적는 되살리는 명령 수
const RESTORES_SHOWN = 10

// 하루 셈에서 남긴 것으로 세는 까닭. 유예를 기다리거나 지울 예정인 것은 세지 않아 null 이다
function keptAs(entry: Entry, now: number): KeptCause | "blocked" | null {
  const since = entry.temp ? entry.temp.unowned_since : entry.first_seen
  if (!since || !daysPast(since, now, GRACE_MS)) return null
  if (entry.blocked) return "blocked"
  // 갈래를 적지 않던 버전의 항목도 센다
  return entry.verdict === "delete" ? null : (entry.cause ?? entry.temp?.why ?? (entry.verdict === "notify" ? "work" : "unsure"))
}

function grouped<K extends string>(titles: Record<K, string>, counts: Partial<Record<K, number>>): string {
  const parts = (Object.keys(titles) as K[]).flatMap((key) => (counts[key] ? [`${titles[key]} ${counts[key]}`] : []))
  return parts.length ? `(${parts.join(", ")})` : ""
}

type Day = { kept: number; lines: string[]; worth: boolean }

// 마지막 셈 뒤 하루의 셈. worth 는 이것만으로도 알릴 만한지다
function dayOf(repo: string, { entries, daily, removed }: Orphans, now: number): Day {
  const counts: Partial<Record<KeptCause | "blocked", number>> = {}
  for (const entry of Object.values(entries)) {
    const why = keptAs(entry, now)
    if (why) counts[why] = (counts[why] ?? 0) + 1
  }
  const kept = Object.values(counts).reduce((sum, n) => sum + n, 0)
  const gone = removed ? removed.base + removed.remote + removed.local : 0
  const grown = gone === 0 && daily ? kept - daily.kept : 0
  const restore = removed?.restore ?? []
  const more = restore.length - RESTORES_SHOWN
  const lines = [
    `하루 셈: 지움 ${gone}개${removed ? grouped(REMOVED_TITLE, removed) : ""}, 남김 ${kept}개${grouped(KEPT_TITLE, counts)}${grown > 0 ? `. 지운 것은 없고 남긴 것이 전날보다 ${grown}개 늘었다` : ""}`,
    ...(restore.length ? ["보관한 커밋 되살리기:", ...restore.slice(0, RESTORES_SHOWN).map((command) => `- ${command}`)] : []),
    ...(more > 0 ? [`- 밖 ${more}개는 ${stateFile(repo, "orphan-history.jsonl")} 의 restore 칸에 있다`] : []),
  ]
  return { kept, lines, worth: gone > 0 || grown > 0 }
}

// 저장소에 하루 한 번 보내는 알림과, 보낸 뒤(보낼 것이 없으면 바로) 적을 값. 하루 셈은 셈을 시작한 때부터 하루마다 넣는다
type DailyNotice = { notice: { text: string; count: number } | null; patch: Omit<Orphans, "entries"> | null }

function dailyNotice(repo: string, saved: Orphans, now: number): DailyNotice {
  const marks = marksNotice(repo, saved, now)
  // 셀 것이 생긴 적 없는 저장소에는 기록을 만들지 않는다
  if (!saved.daily && !saved.removed && !marks && !Object.keys(saved.entries).length) return { notice: null, patch: null }
  const at = new Date(now).toISOString()
  const waiting = [tempNotice(repo, saved, now), marks].filter((part) => part !== null)
  const allowed = daysPast(saved.temp_notified_at, now, TEMP_NOTICE_MS)
  const day = dayOf(repo, saved, now)
  const due = saved.daily !== undefined && daysPast(saved.daily.at, now, TEMP_NOTICE_MS)
  const start = { daily: { at, kept: day.kept } }
  // 하루를 센 것이 아니면 지운 수를 이어 센다
  const counted = due ? { ...start, removed: undefined } : saved.daily ? {} : start
  if (allowed && (waiting.length || (due && day.worth))) {
    const text = [...(due ? day.lines : []), ...waiting.map((part) => part.text)].join("\n")
    const count = waiting.reduce((sum, part) => sum + part.count, 0) || 1
    return { notice: { text, count }, patch: { temp_notified_at: at, ...counted, ...(marks && marksSent(saved, now)) } }
  }
  // 알릴 것이 하루 제한만 기다리면 셈도 그 알림까지 미룬다. 여기서 새로 시작하면 두 시각이 어긋난 채 날마다 빠진다
  return { notice: null, patch: !saved.daily || (due && !day.worth && !waiting.length) ? counted : null }
}

// 남긴 임시 워크트리와 남김 표시를 저장소의 주 Run 에 알리고 그 수를 돌려준다. 보내지 못하면 던지고 시각을 적지 않는다
export async function sendTempNotice(repo: string, run: string | null, now = Date.now(), send: typeof sendNotice = sendNotice): Promise<number> {
  if (!run) return 0
  const done = await withOrphanLock(repo, async () => {
    const saved = loadOrphans(repo)
    const { notice, patch } = dailyNotice(repo, saved, now)
    if (notice) send("TEMP-WORKTREE-KEPT", null, notice.text, run, repo)
    if (patch) saveEntries(repo, saved.entries, patch)
    return notice?.count ?? 0
  })
  return done?.value ?? 0
}

// 알린 대상 수를 돌려준다. 잠금을 잡지 못하면 0 이다
export async function sendOrphanNotice(repo: string, run: string | null, now = Date.now(), send: typeof sendNotice = sendNotice): Promise<number> {
  if (!run) return 0
  const done = await withOrphanLock(repo, async () => {
    const saved = loadOrphans(repo)
    const { entries } = saved
    const due = dueEntries(entries, now)
    const records = recordsNotice(repo, saved, now)
    if (!due.length && !records) return 0
    send("ORPHAN-KEPT", null, [...(records ? [records] : []), ...(due.length ? [noticeText(repo, due)] : [])].join("\n"), run, repo)
    const at = new Date(now).toISOString()
    for (const [, entry] of due) entry.notified_at = at
    saveEntries(repo, entries, records ? { records_notified_at: at } : {})
    return due.length + (records ? 1 : 0)
  })
  return done?.value ?? 0
}

function lazy<V>(read: () => V): () => V {
  const only = memo<true, V>(read)
  return () => only(true)
}

// 대상 하나의 알림을 받을 Run 을 고르는 함수를 만든다. 순서는 설계의 "알림을 받을 코디네이터" 다.
//   1. 그 워크트리를 띄운 Run. 코디네이터가 살아 있고 메인이 없던 저장소에 띄운 기록일 때
//   2. 저장소의 메인. 없으면 설정 pipeline.main_repos 로 그 저장소를 맡은 메인
//   3. 지금 도는 루프의 주 Run(noticeRun)
// entry 가 null 이면 저장소 하나의 알림을 받을 Run 이다. 1번을 건너뛰고, 2번의 띄우기 기록은 저장소의 것을 최신순으로 모두 본다
function receiverOf(repo: string, noticeRun: string | null): (entry: Entry | null) => string | null {
  const alive = aliveRuns()
  const known = lazy(() => registeredMain(repo))
  const covering = lazy(() => {
    const { main } = findReceivingMain(repo, process.cwd())
    if (main.kind === "unknown") throw new ReceiverUnknown(main.error)
    return main.kind === "main" ? main.run : null
  })
  const launches = allLaunches(repo)
  return (entry) => {
    const launch: Launch | undefined = entry === null ? undefined : launches.find((row) => (entry.path ? realPath(row.worktree) === entry.path : row.branch === entry.branch))
    if (launch?.run && legacyOwned(launch, launch.run) && alive(launch.run)) return launch.run
    return known() ?? recordedMain(repo, entry === null ? launches : [launch], alive) ?? covering() ?? noticeRun
  }
}

// 루프가 꺼진 다른 저장소의 남은 작업과 지운 것을 알린다. 보낸 것은 바로 적어, 한 Run 에 보내지 못해도 다른 Run 의 것은 다시 보내지 않는다.
// 받을 Run 을 정하지 못했거나 보내지 못한 것은 알린 시각을 적지 않아 다음 차례가 다시 정한다
export async function sendOtherRepoNotice(repo: string, noticeRun: string | null, now = Date.now(), send: typeof sendNotice = sendNotice): Promise<{ notified: number; failed: string[] }> {
  const failed = new Set<string>()
  const done = await withOrphanLock(repo, async () => {
    const saved = loadOrphans(repo)
    const { entries } = saved
    const due = dueEntries(entries, now)
    const { notice: temp, patch } = dailyNotice(repo, saved, now)
    if (!temp && patch) saveEntries(repo, entries, patch)
    const records = recordsNotice(repo, saved, now)
    if (!due.length && !temp && !records) return 0
    const receiver = receiverOf(repo, noticeRun)
    const byRun = new Map<string, [string, Entry][]>()
    for (const row of due) {
      try {
        const run = receiver(row[1])
        if (run) byRun.set(run, [...(byRun.get(run) ?? []), row])
        else failed.add("받을 코디네이터가 없다")
      } catch (e) {
        if (!(e instanceof ReceiverUnknown)) throw e
        failed.add(e.message)
      }
    }
    let notified = 0
    for (const [run, rows] of byRun) {
      // 그 저장소의 루프가 켜졌으면 그 루프가 이어 알린다
      const present = loopPresent(repo)
      if (present) {
        failed.add(present)
        break
      }
      try {
        send("ORPHAN-KEPT", null, `저장소 ${repo}\n${noticeText(repo, rows)}`, run)
      } catch (e) {
        failed.add((e as Error).message.split("\n")[0])
        continue
      }
      for (const [, entry] of rows) entry.notified_at = new Date(now).toISOString()
      saveEntries(repo, entries)
      notified += rows.length
    }
    // 저장소 하나의 알림
    const whole = [
      ...(records ? [{ kind: "ORPHAN-KEPT" as const, text: records, count: 1, mark: { records_notified_at: new Date(now).toISOString() } }] : []),
      ...(temp ? [{ kind: "TEMP-WORKTREE-KEPT" as const, ...temp, mark: patch! }] : []),
    ]
    for (const { kind, text, count, mark } of whole) {
      try {
        const run = receiver(null)
        const present = loopPresent(repo)
        if (!run || present) failed.add(present ?? "받을 코디네이터가 없다")
        else {
          send(kind, null, `저장소 ${repo}\n${text}`, run)
          saveEntries(repo, entries, mark)
          notified += count
        }
      } catch (e) {
        failed.add((e as Error).message.split("\n")[0])
      }
    }
    return notified
  })
  let removed = 0
  try {
    removed = await sendRemovedNotice(repo, null, send)
  } catch (e) {
    failed.add((e as Error).message.split("\n")[0])
  }
  return { notified: (done?.value ?? 0) + removed, failed: [...failed] }
}
