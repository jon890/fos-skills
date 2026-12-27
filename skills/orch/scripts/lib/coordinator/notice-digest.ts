// 루프 알림을 바로 보낼 것과 모아 보낼 것으로 가른다. 코디네이터 채팅에 깨움이 너무 자주 끼어들어서 할 일만 바로 깨운다(사용자 결정 2026-11-10).
//
// 바로 보내는 kind(코디네이터가 무언가 해야 한다): CI-FAILED, QUEUE-CONFLICT, CONFLICT-*, WORKER-LOST, UNANSWERED, WORKER-STALLED, WORKER-IDLE,
//   DONE-SUSPECT, DONE-RETURNED, LOOP-UPDATE-FAIL, DECISION-PENDING, HEAVY-SLOT-HELD, HEAVY-MEMORY-WAIT, FINISH-MISSING, NIGHT-LOG, DISK-LOW. 이 파일에 없는 kind 도 바로 보낸다. 새 kind 를 놓치지 않으려는 것이다.
//   같은 틱에 새로 끊긴 dispatch 는 lostNotice 로 본문 하나에 모은다. WORKER-LOST 는 모아 보내지 않는다.
// 모아 보내는 kind(DIGEST_KINDS): WATCH-ERROR, LEGACY-NOTICE, STAGE-STALLED, LOOP-RESTARTED, TEST-TIMES-WEEKLY. 안내이거나 다음 틱에 풀리는 일이다.
//   LOOP-UPDATED, BOARD-AUTO, LAUNCH-WAIT-STARTED, LAUNCH-WAIT-LONG, LIMIT-CHECK, NETWORK-DOWN, NETWORK-UP 도 모은다. 코디네이터가 받은 알림의 약 40% 가
//   이 종류였고 깨워도 할 일이 없었다(사용자 결정 2026-12-12). LOOP-UPDATED 가 들었으면 DIGEST 본문 맨 위 줄에 유휴 시간에 알아서 업데이트된다는 설명을 둔다.
//   APPROVAL-EXPIRED(누른 뒤 기한이 지나 정리가 닫은 승인 카드)도 모은다. 카드는 이미 닫혔고 필요하면 다시 올리면 된다.
//   CLOUD-STARTED, CLOUD-START-FAILED(클라우드 세션의 시작과 시작 실패)도 모은다. 실패한 작업은 대기 목록으로 돌아가 맥에서 기다린다.
//   DOCKER-CACHE(상주 루프가 줄인 Docker 빌드 캐시와 회수한 양), DOCKER-CACHE-STUCK(그 일이 사흘 이어 실패)도 모은다. 급하지 않은 안내다.
//   CI-FAILED 가운데 취소만 있는 실패도 CI 감시(loop/steps/ci.ts)가 queueDigest 로 직접 쌓는다. 일부러 취소한 CI 라 바로 할 일이 없다. 그 밖의 CI-FAILED 는 바로 보낸다.
//   LOOP-UPDATED 만 쌓였으면 주기가 지나도 보내지 않고 들고 있는다. 할 일 없이 코디네이터와 사람을 깨우던 알림이다(사용자 결정 2026-12-14).
//   들고 있는 것은 다른 kind 가 섞인 DIGEST, 바로 보내는 다음 알림(run-notice.ts 의 sendNotice, deliverNotice) 끝 줄, 세션 시작 때 보는 orch status 의
//   LOOP-UPDATED-HELD 줄에 한 줄로 묶어 보인다(loopUpdateLine).
//   loop.log 에는 그 틱에 남고(호출자가 쓴다), Run 메시지는 state/notice-digest/<runKey>.json 에 쌓았다가 주기(pipeline.digest_sec, 기본 1800초)마다 DIGEST 하나로 보낸다.
//   모을 것이 없으면 보내지 않는다. 마지막으로 보낸 시각(sent_at)은 처음 쌓은 시각으로 시작한다.
//   같은 WATCH-ERROR 가 연속 세 번째 틱에(streaks) 그 틱에 바로 한 번 보낸다.
// 파일의 형식은 notice-digest.schema.ts 와 network-outages.schema.ts 가 정한다.
import { existsSync, readFileSync } from "node:fs"
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { stateFile } from "../state-layout.ts"
import { saveText, textOf, withStateLock } from "../fs.ts"
import { runKey } from "./loop.ts"
import { parseNetworkOutages, type NetworkOutage, type TickKind } from "./network-outages.schema.ts"
import { parseNoticeDigest, type DigestItem, type ErrorStreak, type NoticeDigest } from "./notice-digest.schema.ts"
import { noticeNext } from "../help/notices.ts"
import { withNext } from "../help/next.ts"
import { notifyRun } from "./notice-transport.ts"
import type { GhNetworkObservation } from "../github/gh-tick.ts"

// 같은 틱의 끊김 본문. 호출한 쪽이 WORKER-LOST 로 바로 보낸다.
export function lostNotice(lines: string[]): string {
  return lines.join("\n")
}

// 기본값은 키 정의 표(core/config-keys.ts)가 갖는다
export { DEFAULT_DIGEST_SEC } from "../../core/config-keys.ts"
export const DIGEST_KINDS: ReadonlySet<string> = new Set([
  "WATCH-ERROR",
  "LEGACY-NOTICE",
  "STAGE-STALLED",
  "LOOP-RESTARTED",
  "TEST-TIMES-WEEKLY",
  "LOOP-UPDATED",
  "BOARD-AUTO",
  "LAUNCH-WAIT-STARTED",
  "LAUNCH-WAIT-LONG",
  "LIMIT-CHECK",
  "NETWORK-DOWN",
  "NETWORK-UP",
  "APPROVAL-EXPIRED",
  "CLOUD-STARTED",
  "CLOUD-START-FAILED",
  "DOCKER-CACHE",
  "DOCKER-CACHE-STUCK",
])
export const RELOAD_HINT = "루프가 새 설치본으로 다시 떴다. 열린 세션은 유휴 시간에 알아서 업데이트된다"
export const STREAK_LIMIT = 3

// 한 호스트의 장애를 어느 단계에서 겪었는지 기억한다. 느린 단계의 실패는 빠른 단계의 성공만으로 지우지 않는다.
// NETWORK-DOWN, NETWORK-UP 은 DIGEST 로 모은다.
export function reportNetworkChanges(repo: string, run: string, tick: TickKind, observations: GhNetworkObservation[]): void {
  if (!observations.length) return
  const file = stateFile(repo, "notice-digest", `${runKey(run)}.network.json`)
  const failures = new Set(observations.filter(({ failed }) => failed).map(({ host }) => host))
  if (!failures.size && !file.read(existsSync)) return
  withStateLock(file, (path, lock) => {
    let active: NetworkOutage[] = []
    try {
      active = parseNetworkOutages(JSON.parse(readFileSync(path, "utf8")))
    } catch {
      /* 처음 기록하거나 파일이 깨졌다 */
    }
    const hosts = new Set(observations.map(({ host }) => host))
    for (const host of hosts) {
      const entry = active.find((candidate) => candidate.host === host)
      if (failures.has(host)) {
        if (entry) {
          if (!entry.ticks.includes(tick)) entry.ticks.push(tick)
        } else {
          queueDigest(repo, run, "NETWORK-DOWN", host)
          active.push({ host, ticks: [tick] })
        }
      } else if (entry) {
        const pending = entry.ticks.filter((kind) => tick !== "all" && kind !== "all" && kind !== tick)
        if (pending.length) entry.ticks = pending
        else {
          queueDigest(repo, run, "NETWORK-UP", host)
          active = active.filter((candidate) => candidate !== entry)
        }
      }
    }
    if (!lock.held()) return
    writeFileAtomic(path, JSON.stringify(active))
  })
}

const fileOf = (repo: string, run: string) => stateFile(repo, "notice-digest", `${runKey(run)}.json`)

function load(repo: string, run: string): NoticeDigest | null {
  const text = textOf(fileOf(repo, run))
  if (text === null) return null
  try {
    return parseNoticeDigest(JSON.parse(text))
  } catch {
    // 깨진 파일은 새로 쓴다
    return null
  }
}

// 다른 틱의 프로세스가 같은 파일을 쓴다. 잠금 안에서 읽고 바꿔 서로의 알림을 덮지 않는다. edit 가 false 를 내면 쓰지 않는다
function change(repo: string, run: string, edit: (data: NoticeDigest | null) => NoticeDigest | false): void {
  const file = fileOf(repo, run)
  withStateLock(file, () => {
    const data = edit(load(repo, run))
    if (data) saveText(file, JSON.stringify(data))
  })
}

// change 와 같지만 남은 잠금 때문에 쓰지 못하면 던지지 않고 false 를 낸다. 루프를 끝내거나 이미 보낸 알림을 실패로 알리지 않으려는 자리에 쓴다
function tryChange(repo: string, run: string, edit: Parameters<typeof change>[2]): boolean {
  try {
    change(repo, run, edit)
    return true
  } catch (error) {
    if (!(error instanceof LockTimeout)) throw error
    console.error(`orch-loop: 알림 기록을 쓰지 못했다: ${error.message}`)
    return false
  }
}

// 모아 보낼 kind 의 알림을 쌓는다
export function queueDigest(repo: string, run: string, kind: string, text: string, now = Date.now()): void {
  change(repo, run, (saved) => {
    const data = saved ?? { sent_at: new Date(now).toISOString(), items: [], streaks: {} }
    if (!data.sent_at) data.sent_at = new Date(now).toISOString()
    data.items.push({ kind, text: text.replace(/\s+/g, " ").trim(), at: new Date(now).toISOString() })
    return data
  })
}

// 오류가 이어진 틱 수를 센다. 연속 세 번째 틱에 true 를 낸다(markStreakSent 로 보낸 것을 확정하면 오류가 풀릴 때까지 다시 내지 않는다). reason 이 null 이면 풀린 것이다
export function watchStreak(repo: string, key: string, reason: string | null): boolean {
  if (reason === null && !load(repo, "__streaks__")?.streaks[key]) return false
  let due = false
  tryChange(repo, "__streaks__", (saved) => {
    const data = saved ?? { sent_at: "", items: [], streaks: {} }
    const current = data.streaks[key]
    if (reason === null) {
      delete data.streaks[key]
      return data
    }
    const next: ErrorStreak = current && current.reason === reason ? { ...current, count: current.count + 1 } : { reason, count: 1, sent: false }
    data.streaks[key] = next
    // 보낸 것으로 확정하는 것은 markStreakSent 다. 전송이 실패하면 다음 틱도 true 를 낸다
    due = next.count >= STREAK_LIMIT && !next.sent
    return data
  })
  return due
}

// 연속 오류의 바로 보내기가 성공한 뒤 불러 같은 오류가 풀릴 때까지 다시 보내지 않게 한다
export function markStreakSent(repo: string, key: string): void {
  tryChange(repo, "__streaks__", (data) => {
    if (!data?.streaks[key]) return false
    data.streaks[key].sent = true
    return data
  })
}

// 쌓인 것이 모두 LOOP-UPDATED 인가. 그러면 DIGEST 로 보내지 않고 들고 있는다
export function onlyLoopUpdates(items: readonly DigestItem[]): boolean {
  return items.length > 0 && items.every((item) => item.kind === "LOOP-UPDATED")
}

// LOOP-UPDATED 여러 건을 한 줄로 묶는다. 마지막 건의 시각과 본문을 보이고, 두 건 이상이면 건수를 붙인다. 없으면 null
export function loopUpdateLine(items: readonly DigestItem[]): string | null {
  const updates = items.filter((item) => item.kind === "LOOP-UPDATED")
  const last = updates.at(-1)
  if (!last) return null
  return `- ${last.at.slice(11, 16)} LOOP-UPDATED ${last.text}${updates.length > 1 ? ` (${updates.length}건 묶음)` : ""}`
}

// DIGEST 본문. LOOP-UPDATED 는 들고 있던 것까지 한 줄로 묶어 첫 LOOP-UPDATED 자리에 둔다.
// next 가 true 면 할 일이 있는 줄에 `다음:` 을 붙인다. 같은 할 일은 처음 나온 줄에만 붙인다
export function digestBody(items: readonly DigestItem[], next = false): string {
  const told = new Set<string>()
  const action = (item: DigestItem): string | null => {
    const found = next ? noticeNext(item.kind, item.text) : null
    if (found === null || told.has(found)) return null
    told.add(found)
    return found
  }
  const update = loopUpdateLine(items)
  const lines: string[] = []
  for (const item of items) {
    if (item.kind !== "LOOP-UPDATED") lines.push(withNext(`- ${item.at.slice(11, 16)} ${item.kind} ${item.text}`, action(item)))
    else if (update && !lines.includes(update)) lines.push(update)
  }
  return [...(update ? [RELOAD_HINT] : []), `${items.length}건`, ...lines].join("\n")
}

// 들고 있는 LOOP-UPDATED 를 묶은 줄. 쌓인 것이 LOOP-UPDATED 만일 때만 낸다(다른 kind 가 섞이면 다음 DIGEST 가 보인다)
export function heldLoopUpdates(repo: string, run: string): { line: string; count: number } | null {
  const items = load(repo, run)?.items ?? []
  if (!onlyLoopUpdates(items)) return null
  return { line: `${RELOAD_HINT}. 들고 있던 알림 ${loopUpdateLine(items)!.slice(2)}`, count: items.length }
}

// 다른 알림에 붙여 보인 LOOP-UPDATED 를 앞에서부터 count 건 지운다. 그 사이 쌓인 것은 남긴다
export function dropLoopUpdates(repo: string, run: string, count: number): void {
  tryChange(repo, run, (data) => {
    if (!data) return false
    let left = count
    data.items = data.items.filter((item) => !(item.kind === "LOOP-UPDATED" && left-- > 0))
    return data
  })
}

// 주기가 지났고 쌓인 것이 있으면 DIGEST 하나로 보낸다. LOOP-UPDATED 만 쌓였으면 보내지 않고 들고 있는다.
// 보내지 못하면 남겨 다음 틱이 다시 보낸다. 보냈으면 true
export function flushDigest(repo: string, run: string, intervalSec: number, now = Date.now()): boolean {
  const data = load(repo, run)
  if (!data || data.items.length === 0 || onlyLoopUpdates(data.items)) return false
  if (now - Date.parse(data.sent_at) < intervalSec * 1000) return false
  // 보낸 뒤 기록을 못 지우면 다음 틱이 또 보낸다. 잠금을 잡을 수 있을 때만 보낸다
  if (!tryChange(repo, run, () => false)) return false
  const sent = notifyRun(run, "DIGEST", digestBody(data.items), null, { body: digestBody(data.items, true) })
  if (!sent.ok) {
    console.log(`NOTICE-FAIL DIGEST ${sent.error}`)
    return false
  }
  // 보내는 동안 다른 틱이 쌓은 것은 남긴다. 보낸 것만 뺀다
  const gone = data.items.map((item) => JSON.stringify(item))
  tryChange(repo, run, (saved) => {
    const items = (saved?.items ?? []).filter((item) => {
      const at = gone.indexOf(JSON.stringify(item))
      if (at >= 0) gone.splice(at, 1)
      return at < 0
    })
    return { ...(saved ?? data), items, sent_at: new Date(now).toISOString() }
  })
  return true
}
