// 보드에 반영 안 된 사건(머지, worker 보고, 배포)을 모은다. 압축 훅(hooks/compact-board-context.ts)과 `orch board events` 가 함께 쓴다.
// 읽기만 한다. 보드, 배포 뒤 할 일 목록, Orca 메일을 쓰지 않는다. 판정 기준은 docs/features/board/board-follow/design.md 의 「압축 뒤 미반영 사건」 이다.
//
// 대상 항목: doing, wait 항목. board-sync 와 같이 `feature-repo` 가 이 저장소가 아닌 항목, 다른 저장소 worker 줄(boardOwnership),
//   보드를 다른 저장소와 나눠 쓸 때 이 저장소가 띄우지 않은 항목은 그 저장소가 맡아 뺀다.
//   요청 항목과 마무리(finish-pr)가 도는 PR 은 마무리가 배포 뒤 항목을 고치므로 머지와 배포 사건으로 세지 않는다.
// 사건:
//   merge   열린 단계가 가리키는 PR 이 머지됐는데 `merged-pr` 에 없다. 가리키는 단계는 글의 PR 번호(stepPrs), 사건 꼬리표 `(#N pr|merge)`,
//           마일스톤 `pr`/`merge` 단계(prStages), worker 줄의 `feature-steps` 다. `[deploy]`, `[release]` 단계와 그 꼬리표는 머지 단계가 아니다
//   report  성공한(outcome succeeded) worker_done 을 받은 dispatch 의 줄이 working 으로 남았거나, PR 없는 줄(feature-report pending, 또는 PR 없이 `보고 받기` 단계)의
//           단계가 열렸다. PR 있는 일의 단계는 머지가 끝내므로 머지 전 보고는 세지 않는다(스펙 DECISION16)
//   deploy  배포를 확인한 배포 뒤 할 일의 보드 단계가 열렸거나, 열린 `[deploy]` 단계(꼬리표 `deploy` 포함)의 PR 머지 커밋이 배포 성공이다.
//           배포 실행 시각 자료가 없어 정렬 시각은 머지 시각(할 일은 목록에 넣은 시각)으로 대신한다
//   merge   다른 세션 PR 연결 기록(lib/board/board-follow-state.ts)의 pending(다음 틱을 기다림)과 held(알리고 붙이지 않음) PR 도 머지 사건이다.
//           skipped, ignored, linked 는 보이지 않는다. 고칠 명령은 held 면 무시나 첫 미완료 기능 단계 끝내기, pending 이면 `orch board follow` 다
// 되돌린 PR(auto-undone)은 머지 사건에서 뺀다. 항목에서 제외한 PR(연결 기록의 ignored)은 그 항목의 머지, 배포, 배포 뒤 할 일 사건에서 모두 빼고, 배포를 기다릴 PR 로도 세지 않는다.
// 배포 뒤 확인(checks 칸)이 붙은 열린 단계는 루프가 끝내므로 배포 사건(배포 단계, 배포 뒤 할 일 미러 줄)에서 뺀다.
//   제외한 PR 을 기다리는 확인은 루프가 돌리지 않으므로 붙지 않은 것으로 본다.
//
// 시간 예산: deadline(Date.now() 기준 시각)을 주면 외부 조회 앞마다 넘었는지 보고 EventsTimeout 을 던진다.
import { stepSource } from "../../../../../modules/work-board/item.ts"
import { hiddenStageLine, prRowsOf } from "../../../../../modules/work-board/pr-rows.ts"
import { parseStep } from "../../../../../extensions/work-board/hooks/register.js"
import { parseEventTag, stageTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { prNumbers, isWorkerReportStep, type BoardItem, type BoardStep } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { deployedValue, boardItemId, followupStepPr } from "../../core/followups.ts"
import { parseFollowups, type Followup } from "../../core/followups.schema.ts"
import { stepChecksOf } from "../../core/step-check.ts"
import { eventKinds, eventNumbers, prStages } from "../../core/milestones.ts"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import { context, doneSteps, payload } from "../../core/completion.ts"
import type { Json } from "../../core/lost-workers.ts"
import { boardOwnership, readBoard } from "./board.ts"
import { stepPrs } from "./board-ops.ts"
import { boardPath } from "./board-file.ts"
import { boardRepo } from "../coordinator/main-guard.ts"
import { pathOf } from "../paths.ts"
import { pidFileAlive } from "../process.ts"
import { deliveryRequestItems } from "../coordinator/requests.ts"
import { join } from "node:path"
import { boardSettings } from "./milestones.ts"
import { deployedNow, followupsFile } from "../advance/followups.ts"
import { github, jsonResult } from "../github/port.ts"
import { mainCheckout } from "../git.ts"
import type { RunRow } from "../../core/deploy.ts"
import type { FollowState } from "./board-follow.schema.ts"
import { peekFollowState } from "./board-follow-state.ts"
import { ignoredPrs } from "./board-unmatched.ts"
import { firstOpenFeatureStep } from "../../core/feature-link.ts"
import { textOf } from "../fs.ts"

export type BoardEvent = { item: string; kind: "merge" | "report" | "deploy"; pr?: string; dispatch?: string; at: string; text: string; fix: string }
export type Merged = { mergedAt: string; mergeCommit: string }
export type Report = { dispatch: string; at: string; steps?: number[] | null }

// 판정에 쓰는 입력. 조회 함수는 필요할 때만 부른다
export type EventSources = {
  repo: string
  items: BoardItem[]
  foreignWorktrees: ReadonlySet<string>
  // 보드를 나눠 쓸 때 이 저장소가 맡는 항목. null 이면 모두 맡는다
  ownItems?: ReadonlySet<string> | null
  // 마무리에 맡긴 항목(요청 항목)과 PR
  requestItems?: ReadonlySet<string>
  finishing?: (pr: string) => boolean
  // 번호마다 머지 정보. 머지되지 않았거나 모르면 그 번호가 없다
  merged: (prs: string[]) => Map<string, Merged>
  // 성공한 worker_done 의 dispatch, 받은 시각, 적은 할 일 번호(`steps=`, 없으면 null)
  reports: () => Report[]
  followups: () => Followup[]
  // 배포 설정이 없으면 null 이다
  deployed: ((mergeCommit: string) => boolean) | null
  // 다른 세션 PR 연결 기록. 없거나 읽지 못하면 빈 기록이다
  links?: () => FollowState["prs"]
}

export class EventsTimeout extends Error {}

export const EVENTS_COMMAND = "`orch board events`"

function stepsOf(item: BoardItem): BoardStep[] {
  const [, lines] = stepSource(item)
  return lines.flatMap((line) => {
    // PR 줄이 있는 항목의 구현 이후 단계 줄은 보드가 단계로 세지 않는다. PR 줄이 모두 머지된 뒤 끝나지 않은 기능 verify, docs-consolidate 는 센다
    const step = hiddenStageLine(item, line.text, line.done) ? null : (parseStep(line) as { number: number; done: boolean } | null)
    return step ? [{ number: step.number, done: step.done, text: line.text }] : []
  })
}

const stepFix = (id: string, step: number) => `orch board step ${id} ${step} done`

// PR 없는 일의 「할 일 번호=단계 번호」 짝(worker 줄의 todo-steps). board-sync 의 --worker-steps 와 같은 값을 읽는다
function todoPairs(row: Record<string, unknown>): Map<number, number> {
  return new Map(
    String(row["todo-steps"] ?? "")
      .split(",")
      .flatMap((pair) => {
        const match = /^(\d+)=(\d+)$/.exec(pair.trim())
        return match ? [[Number(match[1]), Number(match[2])] as const] : []
      }),
  )
}

// 보고가 끝낸 할 일의 열린 단계. 번호 없는 보고는 todo-steps 가 가리키는 단계다. 사건 단계는 사건이 끝내므로 뺀다(board-sync 와 같다)
function todoOwned(item: BoardItem, open: BoardStep[], pairs: Map<number, number>, steps: number[] | null): BoardStep[] {
  const events = eventNumbers(item)
  const targets = steps === null ? new Set(pairs.values()) : new Set(steps.flatMap((number) => (pairs.has(number) ? [pairs.get(number)!] : [])))
  return open.filter((step) => !events.has(step.number) && stageTag(step.text) === null && !parseEventTag(step.text) && targets.has(step.number))
}

export function collectEvents(src: EventSources): BoardEvent[] {
  const events: BoardEvent[] = []
  const items = src.items.filter(
    (item) => (item.status === "doing" || item.status === "wait") && !(item["feature-repo"] && item["feature-repo"] !== src.repo) && (!src.ownItems || src.ownItems.has(item.id)),
  )
  // 다른 세션 PR 연결 기록
  const links = items.length && src.links ? src.links() : {}
  const recordsOf = (item: BoardItem) => (Object.hasOwn(links, item.id) ? links[item.id] : {})
  const isIgnored = (item: BoardItem, pr: string) => ignoredPrs(src.repo, item, links).has(pr)
  // 루프가 끝낼 확인이 붙은 단계 번호. 제외한 PR 을 기다리는 확인은 루프가 돌리지 않으므로 세지 않는다
  const checkedSteps = (item: BoardItem) =>
    new Set(
      stepChecksOf(item)
        .filter((one) => !isIgnored(item, one.pr))
        .map((one) => one.step),
    )
  const handedOff = (item: BoardItem, pr: string) => Boolean(src.requestItems?.has(item.id) || src.finishing?.(pr))

  // 머지: PR 마다 그 PR 을 가리키는 열린 단계 번호
  const pointing = new Map<BoardItem, Map<string, number[]>>()
  const deploySteps = new Map<BoardItem, { step: BoardStep; prs: string[]; all: boolean }[]>()
  // PR 줄에 걸렸고 아직 머지로 적지 않은 PR
  const rowPrs = new Map<BoardItem, string[]>()
  const wanted = new Set<string>()
  for (const item of items) {
    const steps = stepsOf(item)
    const open = steps.filter((step) => !step.done)
    const rows = boardWorkerRows(item)
    const localRows = rows.filter((row) => !src.foreignWorktrees.has(row.worktree))
    const localPrs = new Set(localRows.flatMap((row) => (row.pr ? [String(row.pr)] : [])))
    const foreign = new Set(
      rows
        .filter((row) => src.foreignWorktrees.has(row.worktree) && row.pr)
        .map((row) => String(row.pr))
        .filter((pr) => !localPrs.has(pr)),
    )
    const reflected = prNumbers(item["merged-pr"])
    // 되돌린 PR(orch board undo)은 일부러 붙이지 않은 머지라 사건으로 보이지 않는다. 배포 판정의 마지막 머지는 merged-pr 만 본다
    const undone = prNumbers(item["auto-undone"])
    const eventSteps = eventNumbers(item)
    const map = new Map<string, number[]>()
    const add = (pr: string, number: number) => {
      if (foreign.has(pr) || reflected.has(pr) || undone.has(pr) || isIgnored(item, pr)) return
      const list = map.get(pr) ?? []
      if (!list.includes(number)) list.push(number)
      map.set(pr, list)
    }
    const candidates = new Set([...prNumbers(item.pr), ...localPrs])
    for (const step of open) {
      const tag = parseEventTag(step.text)
      if (tag && (tag.event === "pr" || tag.event === "merge")) add(tag.pr, step.number)
      // 글의 번호는 board-sync 의 갱신 필요 알림과 같은 줄만 센다. 진행 표시, 사건 꼬리표, 사건 단계가 붙은 줄의 번호는 설명이다
      if (tag || stageTag(step.text) !== null || eventSteps.has(step.number) || parseStepMark(step.text)?.mark) continue
      for (const pr of stepPrs(step)) add(pr, step.number)
    }
    for (const pr of candidates) {
      const stages = prStages(item, pr)
      for (const number of [stages?.pr, stages?.merge]) {
        if (number !== undefined && open.some((step) => step.number === number)) add(pr, number)
      }
    }
    for (const row of localRows) {
      if (!row.pr || !row["feature-steps"] || row["feature-report"]) continue
      for (const number of row["feature-steps"].split(",").map(Number)) {
        if (open.some((step) => step.number === number)) add(String(row.pr), number)
      }
    }
    for (const pr of map.keys()) wanted.add(pr)
    pointing.set(item, map)
    const linked = [...new Set(prRowsOf(item).flatMap((row) => row.prs.filter((pr) => !pr.merged && (!pr.repo || pr.repo === src.repo)).map((pr) => String(pr.number))))].filter(
      (pr) => !foreign.has(pr) && !reflected.has(pr) && !undone.has(pr) && !isIgnored(item, pr) && !map.has(pr),
    )
    if (linked.length) {
      rowPrs.set(item, linked)
      for (const pr of linked) wanted.add(pr)
    }

    // 배포 단계: 꼬리표 `(#N deploy)`, 글의 `[deploy]`, 그리고 worker 등록이 글에서 표시를 빼고 stages 칸에 둔 번호(eventKinds)다
    const kinds = eventKinds(item)
    const isDeploy = (step: BoardStep) => {
      const tag = parseEventTag(step.text)?.event
      return tag ? tag === "deploy" : stageTag(step.text) === "deploy" || kinds.get(step.number) === "deploy"
    }
    const checked = checkedSteps(item)
    const deploys = open
      .filter((step) => isDeploy(step) && !checked.has(step.number))
      .map((step) => {
        const tag = parseEventTag(step.text)
        // 태그 없는 배포 단계는 board-sync 처럼 마지막으로 머지된 PR 의 배포로 끝난다. 아직 반영하지 않은 PR 이 있으면 그 PR 들이 모두 머지돼야
        // 하고 가장 늦게 머지된 것을 본다. 모두 반영했으면 merged-pr 의 마지막 PR 이다
        const pending = [...new Set([...prNumbers(item.pr), ...localPrs])].filter((pr) => !reflected.has(pr) && !foreign.has(pr) && !isIgnored(item, pr))
        return { step, prs: tag ? [tag.pr] : pending.length ? pending : [...reflected].slice(-1), all: !tag && pending.length > 0 }
      })
      .filter(({ prs }) => !prs.some((pr) => foreign.has(pr) || isIgnored(item, pr)))
    if (src.deployed && deploys.length) {
      deploySteps.set(item, deploys)
      for (const { prs } of deploys) for (const pr of prs) wanted.add(pr)
    }
  }

  const merged = wanted.size ? src.merged([...wanted]) : new Map<string, Merged>()
  for (const [item, map] of pointing) {
    for (const [pr, numbers] of map) {
      const info = merged.get(pr)
      if (!info || handedOff(item, pr)) continue
      events.push({ item: item.id, kind: "merge", pr, at: info.mergedAt, text: `PR #${pr} 머지`, fix: stepFix(item.id, Math.min(...numbers)) })
    }
  }
  for (const [item, prs] of rowPrs) {
    for (const pr of prs) {
      const info = merged.get(pr)
      if (!info || handedOff(item, pr)) continue
      events.push({ item: item.id, kind: "merge", pr, at: info.mergedAt, text: `PR #${pr} 머지(PR 줄)`, fix: "orch loop status (루프가 꺼졌으면 orch loop start)" })
    }
  }
  for (const item of items) {
    const records = recordsOf(item)
    const done = new Set([...prNumbers(item["merged-pr"]), ...prNumbers(item["auto-undone"])])
    for (const [pr, record] of Object.entries(records)) {
      // 마무리가 돌거나 요청 항목이면 그쪽이 배포 뒤 항목을 고치므로 머지 사건과 같이 뺀다
      if ((record.state !== "pending" && record.state !== "held") || done.has(pr) || handedOff(item, pr)) continue
      const first = record.state === "held" ? firstOpenFeatureStep(stepsOf(item)) : null
      const fix = record.state === "pending" ? "orch board follow" : `orch board ignore ${item.id} ${pr}${first ? ` 또는 ${stepFix(item.id, first.step.number)}` : ""}`
      events.push({ item: item.id, kind: "merge", pr, at: record.mergedAt, text: `PR #${pr} 머지(${record.state === "held" ? "연결 보류" : "연결 대기"})`, fix })
    }
  }
  for (const [item, deploys] of deploySteps) {
    for (const { step, prs, all } of deploys) {
      if (all && !prs.every((one) => merged.has(one))) continue
      const latest = [...prs].filter((one) => merged.has(one)).sort((a, b) => Date.parse(merged.get(b)!.mergedAt) - Date.parse(merged.get(a)!.mergedAt))[0]
      const pr = latest && !handedOff(item, latest) && src.deployed!(merged.get(latest)!.mergeCommit) ? latest : undefined
      if (pr) events.push({ item: item.id, kind: "deploy", pr, at: merged.get(pr)!.mergedAt, text: `PR #${pr} 배포`, fix: stepFix(item.id, step.number) })
    }
  }

  // worker 보고
  const hasRows = items.some((item) => boardWorkerRows(item).some((row) => row.dispatch))
  const reports = hasRows ? new Map(src.reports().map((report) => [report.dispatch, report])) : new Map<string, Report>()
  for (const item of items) {
    const open = stepsOf(item).filter((step) => !step.done)
    const rows = boardWorkerRows(item).filter((row) => !src.foreignWorktrees.has(row.worktree))
    // 공통 `보고 받기` 단계는 board-sync 의 reportStep 처럼 배정 시각이 가장 늦은 구현, 후속 담당자의 보고로만 판정한다
    const reporter = rows
      .filter((row) => row.role === "impl" || row.role === "follow")
      .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))
      .at(-1)
    for (const row of rows) {
      const report = row.dispatch ? reports.get(row.dispatch) : undefined
      if (report === undefined) continue
      const at = report.at
      const base = { item: item.id, kind: "report" as const, dispatch: row.dispatch!, at }
      if (row.status === "working") {
        events.push({ ...base, text: `worker ${row.dispatch} 보고, 줄이 작업 중`, fix: "orch loop status (루프가 꺼졌으면 orch loop start)" })
        continue
      }
      if (row.pr) continue
      const owned =
        row["feature-report"] === "pending" && row["feature-steps"]
          ? open.filter((step) => row["feature-steps"]!.split(",").map(Number).includes(step.number))
          : row !== reporter
            ? []
            : todoPairs(row).size
              ? todoOwned(item, open, todoPairs(row), report.steps ?? null)
              : open.filter((step) => isWorkerReportStep(step.text))
      if (owned.length) events.push({ ...base, text: `worker ${row.dispatch} 보고, 단계가 열림`, fix: stepFix(item.id, owned[0].number) })
    }
  }

  // 배포 뒤 할 일
  const byId = new Map(items.map((item) => [item.id, item]))
  const followups = items.length ? src.followups() : []
  for (const followup of followups) {
    if (!deployedValue(followup.deploy)) continue
    const fix = followup.done_at ? null : `orch followup done ${followup.pr}`
    const base = { kind: "deploy" as const, pr: String(followup.pr), at: followup.added_at, text: `PR #${followup.pr} 배포 뒤 확인` }
    const own = followup.board_item ? byId.get(followup.board_item) : undefined
    const checked = own ? checkedSteps(own) : new Set<number>()
    const step = own ? stepsOf(own).find((one) => !one.done && followupStepPr(one.text) === followup.pr && !checked.has(one.number)) : undefined
    if (own && step && !isIgnored(own, base.pr)) events.push({ ...base, item: own.id, fix: fix ?? stepFix(own.id, step.number) })
    const alone = byId.get(boardItemId(followup.pr))
    if (!followup.board_item && alone) events.push({ ...base, item: alone.id, fix: fix ?? `orch board set ${alone.id} done` })
  }

  const seen = new Set<string>()
  return events
    .filter((event) => {
      const key = [event.item, event.kind, event.pr ?? "", event.dispatch ?? ""].join("\u0000")
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
}

export function eventLine(event: BoardEvent): string {
  return `- ${event.item} ${event.text} → ${event.fix}`
}

// 보이는 줄 수를 넘으면 끝 줄에 남은 개수와 전체 명령을 둔다
export function eventLines(events: BoardEvent[], limit = Infinity): string[] {
  const lines = events.slice(0, limit).map(eventLine)
  if (events.length > limit) lines.push(`${events.length - limit}개 더, ${EVENTS_COMMAND}`)
  return lines
}

function checkDeadline(deadline: number | undefined): void {
  if (deadline !== undefined && Date.now() > deadline) throw new EventsTimeout("사건 조회 시간 예산을 넘었다")
}

// 완료 메시지(completionMessages) 가운데 성공한 보고. 루프의 보드 단계(loop/steps/board.ts)와 같이 outcome succeeded 만 센다
export function successReports(messages: Json[]): Report[] {
  return messages.flatMap((message) => {
    const dispatch = context(message)[1]
    const at = String(message.created_at ?? message.createdAt ?? "")
    return (message.outcome ?? payload(message).outcome) === "succeeded" && typeof dispatch === "string" && dispatch ? [{ dispatch, at, steps: doneSteps(message) }] : []
  })
}

// 실제 저장소의 보드와 상태로 사건을 모은다. 완료 메시지는 부르는 쪽이 준다(lib 이 loop 를 읽지 않게). 없으면 worker 보고는 보지 않는다
export function unreflectedEvents(repo: string, options: { messages?: () => Json[]; deadline?: number; board?: string; onError?: (text: string) => void } = {}): BoardEvent[] {
  const { deadline } = options
  const root = mainCheckout(repo)
  const file = boardPath(root, options.board)
  const items = readBoard(file)
  const { foreignWorktrees, ownItems } = boardOwnership(root, items)
  const shared = boardRepo(root, file) !== root
  let deploy: { workflow: string; branch: string } | null = null
  try {
    deploy = boardSettings(root).deploy
  } catch {
    deploy = null
  }
  const cache = { runs: null as RunRow[] | null }
  return collectEvents({
    repo: root,
    items,
    foreignWorktrees,
    ownItems: shared ? ownItems : null,
    requestItems: deliveryRequestItems(root),
    finishing: (pr) => pidFileAlive(join(pathOf("queue", root), `finish-${pr}.pid`)),
    merged: (prs) => {
      checkDeadline(deadline)
      const found = new Map<string, Merged>()
      type Row = { number?: unknown; mergedAt?: unknown; mergeCommit?: { oid?: unknown } | null; state?: unknown }
      const add = (row: Row) => {
        if (typeof row.mergedAt === "string" && row.mergedAt) found.set(String(row.number), { mergedAt: row.mergedAt, mergeCommit: String(row.mergeCommit?.oid ?? "") })
      }
      const list = jsonResult<Row[]>(github().pulls.list({ state: "merged", limit: 100, fields: "number,mergedAt,mergeCommit" }, { cwd: root, prHistory: false }))
      if (list.ok && Array.isArray(list.data)) for (const row of list.data) if (prs.includes(String(row.number))) add(row)
      for (const pr of prs.filter((one) => !found.has(one))) {
        checkDeadline(deadline)
        const one = jsonResult<Row>(github().pulls.viewJson(pr, "number,state,mergedAt,mergeCommit", { cwd: root }))
        if (one.ok && one.data?.state === "MERGED") add(one.data)
      }
      return found
    },
    reports: () => {
      if (!options.messages) return []
      checkDeadline(deadline)
      // 메일을 읽지 못하면(worker 터미널은 코디네이터 Run 을 읽지 못한다) worker 보고 사건만 빼고 나머지는 보인다
      try {
        return successReports(options.messages())
      } catch (e) {
        options.onError?.(`worker 보고를 읽지 못해 보고 사건을 뺐다: ${(e as Error).message.split("\n")[0]}`)
        return []
      }
    },
    followups: () => {
      // 옮겨 둔 깨진 파일이 있어도 지금 목록은 읽으려고 peekFollowups 를 쓰지 않는다. 읽지 못하면 배포 뒤 할 일 사건만 뺀다
      const text = textOf(followupsFile(root))
      try {
        return text === null ? [] : parseFollowups(JSON.parse(text))
      } catch {
        return []
      }
    },
    // 깨진 연결 기록은 연결 사건만 뺀다
    links: () => {
      try {
        return peekFollowState(root).prs
      } catch {
        return {}
      }
    },
    deployed: deploy
      ? (merge) => {
          checkDeadline(deadline)
          return deployedNow(root, merge, deploy!, cache)
        }
      : null,
  })
}
