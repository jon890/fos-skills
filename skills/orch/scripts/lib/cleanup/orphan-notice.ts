// 주인 없이 남은 것을 주 Run 에 ORPHAN-KEPT 하나로 모아 알린다. 유예가 지난 알림 대상만, 한 번만 알린다.
// 보내기에 성공했을 때만 알린 시각을 적어, 실패하면 다음 틱이 다시 보낸다. Run 이 없으면 보내지도 적지도 않는다.
// 루프가 꺼진 다른 저장소의 것은 대상마다 받을 Run 을 골라 Run 마다 하나로 모은다(sendOtherRepoNotice).

import { existsSync } from "node:fs"
import { orchWord } from "../commands.ts"
import { readLoop } from "../coordinator/loop.ts"
import { findMain, findReceivingMain, runAlive } from "../coordinator/main-coordinator.ts"
import { legacyOwned } from "../coordinator/main-guard.ts"
import { sendNotice } from "../coordinator/run-notice.ts"
import { realPath } from "../fs.ts"
import { allLaunches } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { shQuote } from "../py.ts"
import { GRACE_MS, loadEntries, saveEntries, withOrphanLock } from "./orphan-record.ts"
import { loopPresent } from "./orphan-repos.ts"
import type { Entries, Entry } from "./orphans.schema.ts"

// 알림 하나에 이름을 적는 무시 파일 수
const NAMES_SHOWN = 10

export function orphanItem(repo: string, key: string, entry: Entry): string {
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
    `  이유: ${entry.reasons.join(", ")}`,
    `  이어 가기: ${carryOn}`,
    `  버리기: ${unregister}${orchWord()} cleanup discard ${shQuote(gone ? branch : (entry.path ?? branch))} --repo ${shQuote(repo)}`,
  ].join("\n")
}

function dueEntries(entries: Entries, now: number): [string, Entry][] {
  return Object.entries(entries).filter(([, entry]) => entry.verdict === "notify" && !entry.notified_at && entry.first_seen && now - Date.parse(entry.first_seen) >= GRACE_MS)
}

function noticeText(repo: string, due: readonly [string, Entry][]): string {
  return [`주인 없이 남은 워크트리와 브랜치 ${due.length}개가 24시간 넘게 남아 있다.`, ...due.map(([key, entry]) => orphanItem(repo, key, entry))].join("\n")
}

// 알린 대상 수를 돌려준다. 잠금을 잡지 못하면 0 이다
export async function sendOrphanNotice(repo: string, run: string | null, now = Date.now(), send: typeof sendNotice = sendNotice): Promise<number> {
  if (!run) return 0
  const done = await withOrphanLock(repo, async () => {
    const entries = loadEntries(repo)
    const due = dueEntries(entries, now)
    if (!due.length) return 0
    send("ORPHAN-KEPT", null, noticeText(repo, due), run, repo)
    for (const [, entry] of due) entry.notified_at = new Date(now).toISOString()
    saveEntries(repo, entries)
    return due.length
  })
  return done?.value ?? 0
}

// Orca 를 읽지 못해 받을 Run 을 정하지 못했다
class ReceiverUnknown extends Error {}

function memo<K, V>(read: (key: K) => V): (key: K) => V {
  const seen = new Map<K, V>()
  return (key) => {
    if (!seen.has(key)) seen.set(key, read(key))
    return seen.get(key)!
  }
}

function lazy<V>(read: () => V): () => V {
  const only = memo<true, V>(read)
  return () => only(true)
}

// 대상 하나의 알림을 받을 Run 을 고르는 함수를 만든다. 순서는 설계의 "알림을 받을 코디네이터" 다.
//   1. 그 워크트리를 띄운 Run. 코디네이터가 살아 있고 메인이 없던 저장소에 띄운 기록일 때
//   2. 저장소의 메인. 없으면 설정 pipeline.main_repos 로 그 저장소를 맡은 메인
//   3. 지금 도는 루프의 주 Run(noticeRun)
// 루프를 멈추면 Run 등록이 지워져 findMain 이 없다고 하므로, 남은 loop.json 과 띄우기 기록에 적힌 메인도 본다
function receiverOf(repo: string, noticeRun: string | null): (entry: Entry) => string | null {
  const alive = memo((run: string) => {
    const live = runAlive(run)
    if (live === null) throw new ReceiverUnknown("Orca 에서 코디네이터를 조회하지 못했다")
    return live
  })
  const known = lazy(() => {
    const main = findMain(repo)
    if (main.kind === "unknown") throw new ReceiverUnknown(main.error)
    return main.kind === "main" ? main.run : null
  })
  const covering = lazy(() => {
    const { main } = findReceivingMain(repo, process.cwd())
    if (main.kind === "unknown") throw new ReceiverUnknown(main.error)
    return main.kind === "main" ? main.run : null
  })
  const launches = allLaunches(repo)
  const loop = readLoop(repo)
  return (entry) => {
    const launch: Launch | undefined = launches.find((row) => (entry.path ? realPath(row.worktree) === entry.path : row.branch === entry.branch))
    if (launch?.run && legacyOwned(launch, launch.run) && alive(launch.run)) return launch.run
    const main = known()
    if (main) return main
    for (const run of [loop?.bound_run, loop?.run, launch?.main_guard?.main]) if (typeof run === "string" && run && alive(run)) return run
    return covering() ?? noticeRun
  }
}

// 루프가 꺼진 다른 저장소의 남은 작업을 알린다. 보낸 것은 바로 적어, 한 Run 에 보내지 못해도 다른 Run 의 것은 다시 보내지 않는다.
// 받을 Run 을 정하지 못했거나 보내지 못한 것은 알린 시각을 적지 않아 다음 차례가 다시 정한다
export async function sendOtherRepoNotice(repo: string, noticeRun: string | null, now = Date.now(), send: typeof sendNotice = sendNotice): Promise<{ notified: number; failed: string[] }> {
  const failed = new Set<string>()
  const done = await withOrphanLock(repo, async () => {
    const entries = loadEntries(repo)
    const due = dueEntries(entries, now)
    if (!due.length) return 0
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
    return notified
  })
  return { notified: done?.value ?? 0, failed: [...failed] }
}
