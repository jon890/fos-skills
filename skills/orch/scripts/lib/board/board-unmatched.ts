// 못 맞춘 머지 기록. 형식은 lib/board/board-unmatched.schema.ts 가 정의한다. 모든 읽기·갱신은 파일 옆 잠금으로 보호한다.
// 기록 실패는 머지 마무리를 실패로 바꾸지 않는다. 성공한 전송만 notified 에 남긴다.
// 기록을 지우는 때(pruneUnmatched): 항목이 없어졌거나, 끝나지 않은 단계가 없거나, 이 PR 의 꼬리표가 붙은 단계가 끝났을 때다.
//   다른 PR 의 꼬리표가 붙은 단계가 끝나도 이 PR 의 기록은 남는다.
// 항목에서 제외한 PR(orch board ignore, 연결 기록의 ignored)은 기록하지 않는다. 남은 기록은 ignore 가 바로 지우고(clearUnmatched), 놓친 것은 pruneUnmatched 가 지운다.
// PR 줄을 고를 근거가 없는 머지(unpicked, recordUnpicked)는 단계가 아니라 PR 줄로 푼다. 보드 맞추기가 여전히 근거가 없다고 볼 때만 남기고, orch board pr-row --move 가 바로 지운다.
//   항목이 done 이 됐으면 한 번 알린 뒤에 지운다. 아직 알리지 않은 기록은 done 이어도 남긴다.
// 다른 항목의 PR 을 기다리는 단계가 저절로 풀리지 않는 것(waiting, recordWaiting)도 여기 적어 한 번 알린다. 그 PR 이 머지 없이 닫혔거나, 머지됐는데 wait 표시를 떼지 못한 때다.
//   기다리는 줄이 여럿이어도 항목과 PR 마다 하나다. 그 단계가 더 기다리지 않거나 까닭이 풀리면 지운다.
//   제외 여부는 이 기록의 잠금 안에서 읽는다. ignore 는 연결 기록을 먼저 바꾸고 지우므로, 동시에 돌아도 제외한 PR 의 기록이 남지 않는다.
//   연결 기록을 읽지 못하면 제외한 PR 이 없는 것으로 보고 기록을 남긴다.
import { existsSync } from "node:fs"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import { prNumbers, unmatchedMerge, unmatchedResolved as resolved } from "../../core/board.ts"
import { parseEventTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import type { BoardItem, BoardStep } from "../../core/board.ts"
import { stepPrs } from "./board-ops.ts"
import { savedText, withLongStateLock, withStateLock } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import type { FollowState } from "./board-follow.schema.ts"
import { peekFollowState, updateFollowState } from "./board-follow-state.ts"
import { parseBoardUnmatched, type BoardUnmatched, type UnmatchedEntry } from "./board-unmatched.schema.ts"
import { notifyRun } from "../coordinator/run-notice.ts"
import { unmatchedNext } from "../help/board.ts"
import { withNext } from "../help/next.ts"

export const eventReferences = (steps: BoardStep[]) =>
  steps.flatMap((step) => {
    const tag = parseEventTag(step.text)
    return tag ? [{ ...tag, done: step.done }] : []
  })

export function unmatchedResolved(steps: BoardStep[], pr: string): boolean {
  return resolved(steps, pr, eventReferences(steps))
}

export const unmatchedLine = (id: string, pr: string, { unpicked, waiting }: Pick<UnmatchedEntry, "unpicked" | "waiting"> = {}): string => {
  if (waiting === "closed")
    return withNext(
      `BOARD-UNMATCHED ${id} PR #${pr}: 머지 없이 닫혔는데 이 PR 을 기다리는 단계가 있다`,
      `orch board show ${id} 로 단계를 본다. 다른 PR 을 기다리면 wait 표시는 orch board step ${id} <번호> wait "PR #<새 번호> 머지", 줄 끝 꼬리표는 orch board step ${id} <번호> text "<글>" --on "<새 번호> merge" 로 바꾼다. 더 기다리지 않으면 wait 표시는 plain 으로 떼고, 꼬리표 줄은 done 으로 끝낸 뒤 할 일을 새 단계로 더한다`,
    )
  if (waiting === "stuck")
    return withNext(
      `BOARD-UNMATCHED ${id} PR #${pr}: 머지됐는데 이 PR 을 기다리던 단계의 wait 표시를 떼지 못했다`,
      `orch board show ${id} --full 로 번호가 겹치거나 줄 규칙을 어긴 단계를 고친 뒤 orch board step ${id} <번호> plain 으로 표시를 뗀다`,
    )
  return unpicked
    ? withNext(
        `BOARD-UNMATCHED ${id} PR #${pr}: 머지됐지만 걸 PR 줄의 근거가 없다`,
        `맞는 줄이 있으면 orch board pr-row ${id} <번호> --move ${pr} --merged. 이 항목과 관계없는 PR 이면 orch board ignore ${id} ${pr} 로 뺀다`,
      )
    : withNext(`BOARD-UNMATCHED ${id} PR #${pr}`, unmatchedNext(id, pr))
}

const fileOf = (repo: string) => stateFile(repo, "board-unmatched.json")

// 기록 잠금 안에서 읽고, write 면 고친 값을 쓴다. 읽거나 쓰지 못하면 던진다
function locked<T>(file: StateFile, write: boolean, work: (data: BoardUnmatched) => T): T {
  return withStateLock(file, (path) => {
    const data = parseBoardUnmatched(JSON.parse(savedText(file) ?? '{"items":{}}'))
    const result = work(data)
    if (write) {
      writeFileAtomic(path, JSON.stringify(data))
    }
    return result
  })
}

function access<T>(repo: string, write: boolean, work: (data: BoardUnmatched) => T): T | undefined {
  try {
    const file = fileOf(repo)
    if (!write && !file.read(existsSync)) return undefined
    return locked(file, write, work)
  } catch (e) {
    console.error(`board-unmatched: 기록을 읽거나 쓰지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
    return undefined
  }
}

export function unmatchedRecords(repo: string): BoardUnmatched["items"] {
  return access(repo, false, (data) => data.items) ?? {}
}

// 기록이 없다고 보고 항목을 닫거나 합치는 자리가 쓴다. 파일이 없으면 빈 값이고, 있는데 읽지 못하면 던진다. 파일은 고치지 않는다
export function peekUnmatched(repo: string): BoardUnmatched["items"] {
  const file = fileOf(repo)
  return savedText(file) === null ? {} : locked(file, false, (data) => data.items)
}

export function followLinks(repo: string): FollowState["prs"] {
  try {
    return peekFollowState(repo).prs
  } catch (e) {
    console.error(`board-unmatched: 연결 기록을 읽지 못해 제외한 PR 을 확인하지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
    return {}
  }
}

// 이 항목에서 제외한 PR(orch board ignore). 그 항목의 상태, 단계, 요청 완료, 알림을 정하는 자리는 모두 이것으로 뺀다. links 는 followLinks 의 값이다.
// 되돌린 PR(auto-undone)은 그 칸의 규칙을 따르므로 넣지 않는다. PR 줄에 걸린 PR 도 넣는다. worker 줄이 자동으로 다시 맡아 걸린 것일 수 있다.
// 제외는 사람이 그 PR 을 직접 거는 명령(orch board pr-row, step text 와 add-step 의 --on, 배포 뒤 확인을 붙이는 orch board check)이 기록을 지워 푼다(releaseIgnored)
export function ignoredPrs(repo: string, item: BoardItem, links = followLinks(repo)): Set<string> {
  const undone = prNumbers(item["auto-undone"])
  return new Set(Object.keys(links[item.id] ?? {}).filter((pr) => isIgnored(links, item.id, pr) && !undone.has(pr)))
}

// 제외를 푼다. 풀었으면 참이다. 기록을 지우므로 그 뒤로는 처음 보는 PR 과 같게 다룬다. 기록을 읽거나 쓰지 못하면 던진다
export function releaseIgnored(repo: string, id: string, pr: string): boolean {
  if (!isIgnored(peekFollowState(repo).prs, id, pr)) return false
  return updateFollowState(repo, (state) => isIgnored(state.prs, id, pr) && delete state.prs[id][pr])
}

const isIgnored = (links: FollowState["prs"], id: string, pr: string): boolean => links[id]?.[pr]?.state === "ignored"

// 보드 쓰기가 성공한 뒤에만 호출한다. 기존 notified 는 덮지 않는다.
export function recordUnmatched(repo: string, item: Record<string, unknown>, steps: BoardStep[], pr: string): string | null {
  // unmatchedMerge 는 `#49dfc2f9` 같은 id 도 PR 49 로 읽는다. PR 번호로 읽지 않는 줄(stepPrs)은 글을 비워 넘긴다
  const read = steps.map((step) => (stepPrs(step).includes(pr) ? step : { ...step, text: "" }))
  if (!unmatchedMerge(item, read, pr, eventReferences(steps))) return null
  const id = String(item.id)
  return record(repo, id, pr, {}) ? unmatchedLine(id, pr) : null
}

// PR 줄을 고를 근거가 없어 반영하지 않은 머지를 적는다. 이미 적었으면 쓰지 않으므로 틱마다 불러도 알림은 한 번이다
export function recordUnpicked(repo: string, id: string, pr: string): void {
  if (!unmatchedRecords(repo)[id]?.[pr]) record(repo, id, pr, { unpicked: true })
}

// 단계가 기다리는 다른 항목의 PR 이 저절로 풀리지 않는 까닭을 적는다. 처음 적었거나 까닭이 바뀌었을 때만 알림 줄을 낸다
export function recordWaiting(repo: string, id: string, pr: string, waiting: NonNullable<UnmatchedEntry["waiting"]>): string | null {
  const known = unmatchedRecords(repo)[id]?.[pr]
  if (known && (!known.waiting || known.waiting === waiting)) return null
  if (known) clearUnmatched(repo, id, pr)
  return record(repo, id, pr, { waiting }) ? unmatchedLine(id, pr, { waiting }) : null
}

function record(repo: string, id: string, pr: string, extra: Pick<UnmatchedEntry, "unpicked" | "waiting">): boolean | undefined {
  return access(repo, true, (data) => {
    if (isIgnored(followLinks(repo), id, pr)) return false
    if (!Object.hasOwn(data.items, id)) Object.defineProperty(data.items, id, { value: Object.create(null), enumerable: true, configurable: true })
    const records = data.items[id]
    records[pr] ??= { at: new Date().toISOString(), notified: null, ...extra }
    return true
  })
}

// 연결 기록을 ignored 로 바꾸거나 PR 을 PR 줄에 옮긴 뒤에 부른다. 그 항목의 다른 PR 기록은 남긴다
export function clearUnmatched(repo: string, id: string, pr: string, options: { onlyMerge?: boolean } = {}): void {
  if (!fileOf(repo).read(existsSync)) return
  access(repo, true, (data) => {
    const records = data.items[id]
    if (!records) return
    if (options.onlyMerge && (records[pr]?.waiting || records[pr]?.unpicked)) return
    delete records[pr]
    if (Object.keys(records).length === 0) delete data.items[id]
  })
}

// 목록은 잠금 밖에서 얻는다. 조회 실패한 항목(undefined)은 기록을 보존하고 없는 항목(null)은 지운다.
// still 은 PR 줄을 고를 근거가 아직 없는지, 또는 그 PR 을 아직 기다리는지(waiting)다. 두 기록은 단계가 모두 끝나도 이것으로만 지운다. sent 는 그 기록을 이미 알렸는지다
export function pruneUnmatched(repo: string, rows: Map<string, BoardStep[] | null | undefined>, still: (id: string, pr: string, sent: boolean, waiting: boolean) => boolean = () => true): void {
  if (!fileOf(repo).read(existsSync)) return
  access(repo, true, (data) => {
    const links = followLinks(repo)
    for (const [id, records] of Object.entries(data.items)) {
      if (!rows.has(id)) continue
      const steps = rows.get(id)
      if (steps === undefined) continue
      for (const [pr, entry] of Object.entries(records)) {
        if (steps === null || isIgnored(links, id, pr) || (entry.unpicked || entry.waiting ? !still(id, pr, entry.notified !== null, entry.waiting !== undefined) : unmatchedResolved(steps, pr)))
          delete records[pr]
      }
      if (Object.keys(records).length === 0) delete data.items[id]
    }
  })
}

// 외부 전송은 별도 잠금으로 직렬화한다. 기록 잠금은 전송 전에 읽고 전송 뒤 새 목록에 합칠 때만 잡는다.
// 전송은 발신자 재시도까지 두 번, 각 60초 한도다. 전송 잠금의 만료는 그보다 길게 둔다.
export function notifyUnmatched(repo: string, run: string | null, send = notifyRun): void {
  if (!run || !fileOf(repo).read(existsSync)) return
  const candidates = unmatchedRecords(repo)
  for (const [id, records] of Object.entries(candidates))
    for (const pr of Object.keys(records)) {
      try {
        withLongStateLock(
          fileOf(repo).beside(".notify"),
          () => {
            const entry = access(repo, false, (data) => data.items[id]?.[pr])
            if (!entry || entry.notified) return
            const sent = send(run, "BOARD-UNMATCHED", unmatchedLine(id, pr, entry), Number(pr))
            if (!sent.ok) {
              console.error(`NOTICE-FAIL BOARD-UNMATCHED ${sent.error}`)
              return
            }
            access(repo, true, (data) => {
              const current = data.items[id]?.[pr]
              // 전송 중 풀려 지워졌거나 새로 기록된 것은 건드리지 않는다.
              if (current?.at === entry.at) current.notified = new Date().toISOString()
            })
          },
          { waitMs: 0, staleMs: 180_000 },
        )
      } catch (e) {
        if (!(e instanceof LockTimeout)) console.error(`NOTICE-FAIL BOARD-UNMATCHED ${(e as Error).message}`)
      }
    }
}
