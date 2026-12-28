// 루프가 꺼진 저장소에서 지운 것을 그 저장소의 메인 코디네이터에게 ORPHAN-REMOVED 하나로 모아 알린다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "지운 뒤의 알림" 이 갖는다.
//   지우기 직전에 메인을 찾고(liveRepoMain), 살아 있으면 지운 것을 적고(noteRemoved), 차례의 끝에 보낸다(sendRemovedNotice).
//   보냈을 때만 항목을 지운다. 보내지 못한 것은 다음 차례가 보내고, 그 사이 그 저장소의 루프가 켜졌으면 그 루프가 이어 보낸다.

import { readLoop } from "../coordinator/loop.ts"
import { findMain, runAlive } from "../coordinator/main-coordinator.ts"
import { sendNotice } from "../coordinator/run-notice.ts"
import { savedText, saveText } from "../fs.ts"
import { allLaunches } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { shQuote } from "../py.ts"
import { stateFile } from "../state-layout.ts"
import { withOrphanLock } from "./orphan-record.ts"
import { parseRemoved, type OrphanRemoved, type RemovedItem } from "./orphan-removed.schema.ts"
import { loopPresent } from "./orphan-repos.ts"

const FILE = "orphan-removed.json"

// Orca 를 읽지 못해 받을 Run 을 정하지 못했다
export class ReceiverUnknown extends Error {}

export function memo<K, V>(read: (key: K) => V): (key: K) => V {
  const seen = new Map<K, V>()
  return (key) => {
    if (!seen.has(key)) seen.set(key, read(key))
    return seen.get(key)!
  }
}

// Run 의 코디네이터가 살아 있는지. 같은 Run 은 한 번만 묻고, 조회하지 못하면 던진다
export function aliveRuns(): (run: string) => boolean {
  return memo((run: string) => {
    const live = runAlive(run)
    if (live === null) throw new ReceiverUnknown("Orca 에서 코디네이터를 조회하지 못했다")
    return live
  })
}

// 등록된 Run 으로 정한 메인. 없으면 null 이고, 조회하지 못하면 던진다
export function registeredMain(repo: string): string | null {
  const main = findMain(repo)
  if (main.kind === "unknown") throw new ReceiverUnknown(main.error)
  return main.kind === "main" ? main.run : null
}

// 루프를 멈추면 Run 등록이 지워져 registeredMain 이 없다고 한다. 그래서 남은 loop.json 과 띄우기 기록에 적힌 메인 가운데 살아 있는 것을 찾는다
export function recordedMain(repo: string, launches: readonly (Launch | undefined)[], alive: (run: string) => boolean): string | null {
  const loop = readLoop(repo)
  for (const run of [loop?.bound_run, loop?.run, ...launches.map((row) => row?.main_guard?.main)]) if (typeof run === "string" && run && alive(run)) return run
  return null
}

// 저장소의 살아 있는 메인. pipeline.main_repos 로 맡은 다른 저장소의 메인은 넣지 않는다. 없으면 null 이고, 조회하지 못하면 던진다
export function liveRepoMain(repo: string): string | null {
  return registeredMain(repo) ?? recordedMain(repo, allLaunches(repo), aliveRuns())
}

// 아직 알리지 못한 것. 파일이 깨졌으면 던진다
export function pendingRemoved(repo: string): RemovedItem[] {
  const text = savedText(stateFile(repo, FILE))
  return text === null ? [] : parseRemoved(JSON.parse(text))
}

function saveRemoved(repo: string, items: RemovedItem[]): void {
  saveText(stateFile(repo, FILE), `${JSON.stringify({ items } satisfies OrphanRemoved, null, 2)}\n`)
}

// 지운 것 하나를 적는다. orphans.lock 을 쥔 채로 부른다
export function noteRemoved(repo: string, item: RemovedItem): void {
  saveRemoved(repo, [...pendingRemoved(repo), item])
}

function itemText(repo: string, { path, branch, tip, reason, branch_left, restore }: RemovedItem): string {
  const what = path ? `${path}${branch ? ` (브랜치 ${branch})` : ""}` : `브랜치 ${branch}`
  const command = restore ?? (branch && !branch_left ? `git -C ${shQuote(repo)} branch ${shQuote(branch)} ${tip}` : "")
  return `- ${what}: 끝 커밋 ${tip}\n  이유: ${reason}${command && `\n  되살리기: ${command}`}`
}

// 적어 둔 것을 보내고 보낸 수를 돌려준다. run 은 그 저장소에서 도는 루프의 주 Run 이고, 루프가 꺼진 저장소면 null 이라 메인을 다시 찾는다.
// 보내지 못하면 던지고 항목을 남긴다
export async function sendRemovedNotice(repo: string, run: string | null, send: typeof sendNotice = sendNotice): Promise<number> {
  const done = await withOrphanLock(repo, async () => {
    const items = pendingRemoved(repo)
    if (!items.length) return 0
    if (run === null) {
      // 그 저장소의 루프가 켜졌으면 그 루프가 이어 보낸다
      if (loopPresent(repo)) return 0
      const main = liveRepoMain(repo)
      if (main === null) {
        // 받을 곳이 없다. 지운 이력은 orphan-history.jsonl 에 있다
        saveRemoved(repo, [])
        return 0
      }
      run = main
    }
    send("ORPHAN-REMOVED", null, [`저장소 ${repo}`, `주인이 없고 남은 작업도 없어 ${items.length}개를 지웠다.`, ...items.map((item) => itemText(repo, item))].join("\n"), run)
    saveRemoved(repo, [])
    return items.length
  })
  return done?.value ?? 0
}
