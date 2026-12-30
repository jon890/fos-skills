#!/usr/bin/env node
// 보드를 한 번에 조사하고(orch board audit), 확실한 것만 고친다(--apply). 설계: docs/features/board/board-audit/design.md
//
// 보드 창의 「정할 것 묻기」 요청문이 부른다. 항목마다 gh 를 부르지 않게 번호의 상태는 묶음 조회(PrLookup.refs)로 읽는다.
//
// 판정은 새로 만들지 않는다.
//   항목 상태         board-activity.ts 의 itemActivity. 보드 동기화와 같은 인자를 준다
//   다른 PR 의 대기   board-activity.ts 의 waitedPrs 와 lib/board/board-ops.ts 의 withoutWait
//   기다림의 원인     extensions/work-board/hooks/wait-reasons.js 의 waitCauses, groupCauses
//
// --apply 가 고치는 것(FixKind). 나머지는 후보(CandidateKind)로만 낸다.
//   interim  `PR #N` 으로 시작하고 다른 번호나 주소가 없는 「중간 과정:」 줄을 그 PR 이 끝났을 때 끝낸다(interimPrs)
//   wait     머지된 다른 항목의 PR 을 기다리던 [wait: PR #N 머지] 표시를 뗀다. 단계는 끝내지 않는다
//   status   항목 상태를 doing 이나 wait 로 맞춘다
// 동기화가 먼저 할 것이 있는 항목(브랜치의 PR 잇기, 연결된 PR 의 머지, 일어난 사건, 지난 시각)은 대기 표시와 상태를 고치지 않고 후보로 낸다.
// 그 일은 되돌리기 기록과 알림이 따로 있는 동기화의 것이고, 그 전의 상태는 곧 바뀐다. 무엇이 남았는지는 동기화와 같은 규칙(board-links.ts)으로 본다.
// 동기화가 반영하지 않을 머지는 푸는 명령과 함께 따로 낸다. 반영할지를 제목이나 파일을 읽어야 알면 더 조회하지 않고, 동기화한 뒤에도 남을 때의 명령을 함께 낸다.
// 이유를 적지 않은 날짜 대기(core/wait-basis.ts)는 다른 판정과 관계없이 후보로 내고 끝내지 않는다. 후보 목록의 끝에 모아 한 묶음으로 보인다.
// 동기화가 상태를 정하지 않는 항목(반영이 끝난 기능 PR 이 pr 칸에 남은 항목 따위)은 조사도 정하지 않는다.
// 번호의 상태나 설정을 읽지 못하면 그것이 필요한 판정을 하지 않고 읽지 못했다고 낸다.
//
// 쓰기: 항목마다 한 트랜잭션이다. 읽은 뒤 항목이 바뀌었으면 쓰지 않고 알린다. 동작마다 `audit:<실행 시각>` 표시를 붙여
// orch board undo 가 그 항목의 이번 조사를 한 번에 되돌린다. 항목의 되돌리기 기록은 하나라 앞의 자동 반영 기록을 덮고, 덮은 것을 알린다(overwrites).
//
// 출력: 머리 줄 BOARD-AUDIT 과 네 묶음(사용자가 할 것, 막고 있는 것, 진행 중, 정리)이다. --json 은 같은 자료(AuditReport)를 낸다.
import { existsSync, realpathSync } from "node:fs"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { hideEventTag, parseEventTag, stageTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { groupCauses, waitCauses } from "../../../../extensions/work-board/hooks/wait-reasons.js"
import { allLines, applyOp, find, localIso, progressOf, stepsOf, type Board, type BoardOp, type Item } from "../../../../modules/work-board/ops.ts"
import { INTERIM, type BoardItem, type BoardStep } from "../core/board.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { rawSection } from "../core/config-zone.ts"
import { withoutEvidence } from "../core/evidence.ts"
import { isFeatureItem } from "../core/feature-stages.ts"
import { isObject } from "../core/json.ts"
import { waitEventOf, waitTimeMs } from "../core/step-ready.ts"
import { isDateCondition, waitBases } from "../core/wait-basis.ts"
import { waitEventsOf } from "../core/wait-events.ts"
import { expandArgs } from "../lib/args.ts"
import { itemsOfRepo, itemSteps, prNumbers, readBoard, taggedItemSteps } from "../lib/board/board.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { mergeWaitPr, stepMergeWait, withAutoOps, withoutWait } from "../lib/board/board-ops.ts"
import { scopedSteps, stepPrScope, readScopedPr, withLocalPrScope, type ScopedPrRead } from "../lib/board/step-pr-scope.ts"
import { prRepositoryKey, scopedPrKey, type ScopedPr } from "../core/board-pr-reference.ts"
import { followLinks, ignoredPrs } from "../lib/board/board-unmatched.ts"
import { boardSettings, eventNumbers, stagesOf, type BoardSettings } from "../lib/board/milestones.ts"
import { isStageRow } from "../lib/cloud/board.ts"
import { cloudRecords } from "../lib/cloud/records.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { deliveryRequestItems } from "../lib/coordinator/requests.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { boardHelp } from "../lib/help/board.ts"
import { withNext } from "../lib/help/next.ts"
import { rulesFrom, type LastPrRules } from "../lib/pr/last-pr.ts"
import { PrLookup, type NumberRef, type Pr } from "../lib/pr/pr-lookup.ts"
import { activityRepo, itemActivity, linkedPrs, statusItems, undonePrs, waitedPrs, type PrSnapshot } from "./board-activity.ts"
import { baseTarget, finishRunning, openPrOps, prToLink, rowTargets, syncTurn, tagReached, type MergeTurn } from "./board-links.ts"

const USAGE = "사용법: orch board audit [--apply] [--json] [--repo <폴더>] [--board <파일>] [--not-main <이유>]"
const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  apply: { type: "boolean" },
  json: { type: "boolean" },
  repo: { type: "string" },
  board: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const
// 이만큼 상태와 단계가 바뀌지 않은 항목을 오래됐다고 본다. pipeline.idle_min(30분)은 worker 가 멈췄는지 보는 기준이라 쓰지 않는다
export const OLD_DAYS = 3
const DAY_MS = 24 * 60 * 60 * 1000
const TEXT_WIDTH = 100
const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)

// step 은 단계 번호, line 은 줄 번호다. orch board mark 에는 `L<line>` 으로 준다. 맨 번호는 단계 번호로 읽는다. 둘 다 없으면 항목 전체의 것이다
type Row = { id: string; title: string; step: number | null; line: number | null; text: string }
export type FixKind = "interim" | "wait" | "status"
// sync 동기화가 먼저 할 것이 남았다, stuck 동기화가 반영하지 않는 머지다, ended 끝난 PR 이나 이슈를 가리키는 줄이 열려 있다, wait 저절로 풀리지 않는 대기, old 오래 바뀌지 않은 항목, late 이유를 적지 않은 날짜 대기
export type CandidateKind = "sync" | "stuck" | "ended" | "wait" | "old" | "late"
export type Fix = Omit<Row, "title"> & { kind: FixKind }
// next 는 그 후보에만 맞는 다음 명령이다. 종류마다 같은 안내는 CANDIDATE_NEXT 가 갖는다
export type Candidate = Omit<Row, "title"> & { kind: CandidateKind; reason: string; next: string | null }
export type Blocking = {
  kind: "pr" | "time" | "event" | "text"
  text: string
  pr: number | null
  // 이 저장소의 PR 이면 상태다. 읽지 못했거나 다른 저장소의 PR 이면 null 이다
  state: string | null
  // 그 PR 이 걸린 항목
  holders: string[]
  waits: { id: string; step: number | null }[]
}
export type AuditReport = {
  applied: boolean
  user: Row[]
  blocking: Blocking[]
  doing: (Row & { progress: string | null })[]
  // applied 면 이번에 고친 것, 아니면 --apply 가 고칠 것이다
  fixes: Fix[]
  candidates: Candidate[]
  unread: string[]
  // 고치려 했지만 쓰지 못한 것
  failed: { id: string; reason: string }[]
  // 고치면서 덮는 앞선 자동 반영 기록. 그 반영은 더 되돌릴 수 없다
  overwrites: { id: string; kind: string; pr: string }[]
  // 다른 저장소의 worker 나 PR 이 있어 번호와 상태를 보지 않은 항목
  skipped: string[]
}
type Plan = { item: Item; ops: BoardOp[]; fixes: Fix[] }

// 글이 가리키는 이 저장소의 번호. 근거 괄호 안의 번호와 `다른-저장소#12` 처럼 이름이 붙은 번호는 뺀다
function refsIn(text: string): number[] {
  const found = [...withoutEvidence(hideEventTag(text)).matchAll(/([A-Za-z0-9][\w./-]*)?#([1-9]\d*)(?![A-Za-z0-9])/g)]
  return [...new Set(found.filter((one) => !one[1] || /^(?:pr|issue)$/i.test(one[1])).map((one) => Number(one[2])))]
}

// 끝낼 수 있는 「중간 과정:」 줄의 PR 번호. 줄이 `PR #N` 이나 `PR #N, #M` 으로 시작하고 그 뒤에 숫자, `#`, 주소가 하나도 없을 때만 낸다.
// 다른 일을 함께 적은 줄은 번호를 적는 꼴이 많아 가려낼 수 없다. 그래서 뺄 꼴이 아니라 끝낼 꼴을 정한다. 줄은 지시서의 제목이다(lib/board/board.ts, lib/pr/conflicts.ts)
function interimPrs(text: string): number[] | null {
  const found = /^PR (#[1-9]\d*(?:, ?#[1-9]\d*)*)(?![A-Za-z])([^\p{N}#＃]*)$/u.exec(text.slice(INTERIM.length))
  if (!found || /:\/\/|[\w-]\.[A-Za-z]{2,}\//.test(found[2])) return null
  return found[1].split(",").map((one) => Number(one.trim().slice(1)))
}

const ended = (ref: NumberRef | undefined): boolean => ref !== undefined && ref.state !== "OPEN"

function endedText(number: number, ref: NumberRef): string {
  if (ref.kind === "issue") return `이슈 #${number} 닫힘`
  return ref.state === "MERGED" ? `PR #${number} 머지됨` : `PR #${number} 머지 없이 닫힘`
}

const isUserWait = (condition: string | null): boolean => condition?.startsWith("사용자") ?? false

// 번호와 설정을 한 실행에서 한 번만 읽는다. 고친 뒤 보드를 다시 볼 때도 같은 값을 쓴다
class Reader {
  readonly refs = new Map<number, NumberRef>()
  readonly heads = new Map<string, Pr[] | null>()
  private readonly asked = new Set<number>()
  private readonly lookup: PrLookup
  private readonly scoped = new Map<string, ScopedPrRead>()
  private readonly repo: string
  constructor(repo: string) {
    this.repo = repo
    this.lookup = new PrLookup(repo, "number,state,headRefName")
  }
  read(numbers: Iterable<number>): void {
    const todo = [...new Set(numbers)].filter((n) => !this.asked.has(n))
    for (const n of todo) this.asked.add(n)
    for (const [n, ref] of this.lookup.refs(todo)) this.refs.set(n, ref)
  }
  // 브랜치마다 PR. 읽지 못한 브랜치는 null 이다
  readHeads(branches: Iterable<string>): void {
    const todo = [...new Set(branches)].filter((name) => !this.heads.has(name))
    this.lookup.prefetch(todo)
    for (const name of todo) this.heads.set(name, this.lookup.all(name))
  }
  readScoped(pr: ScopedPr, currentHost: () => string | undefined): ScopedPrRead {
    const key = scopedPrKey(pr)
    if (!this.scoped.has(key)) this.scoped.set(key, readScopedPr(this.repo, pr, currentHost()))
    return this.scoped.get(key)!
  }
}

export type AuditReader = Pick<Reader, "refs" | "heads" | "read" | "readHeads" | "readScoped"> & {
  collect?: (item: BoardItem, numbers: number[], branches: string[], scoped: ScopedPr[]) => void
}

export function audit(repo: string, file: string, reader: AuditReader, now: Date): { report: AuditReport; plans: Plan[] } {
  const items = readBoard(file).filter((item) => item.status !== "done")
  const activity = activityRepo(repo, items, { board: file })
  const settles = statusItems(repo, file, items)
  const local = new Set(itemsOfRepo(repo, file, items).map((item) => String(item.id)))
  const scope = stepPrScope(repo, file)
  const links = followLinks(repo)
  const requests = deliveryRequestItems(repo)
  const unread: string[] = []
  let events: Record<string, unknown> | null = null
  try {
    events = waitEventsOf(loadConfig(repo))
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    unread.push(`설정: ${e.message.replace(/\s+/g, " ")}`)
  }
  let doneAfter: BoardSettings["doneAfter"] | null = null
  try {
    doneAfter = boardSettings(repo).doneAfter
  } catch (e) {
    if (unread.length === 0) unread.push(`설정: ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
  let rules: LastPrRules | null = null
  try {
    rules = rulesFrom(rawSection(loadConfig(repo), "finish"), repo)
  } catch (e) {
    if (unread.length === 0) unread.push(`설정: ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
  if (activity.autoAdvanceError !== null && unread.length === 0) unread.push(`설정: ${activity.autoAdvanceError}`)
  if (activity.cloudsError !== null) unread.push(`클라우드 작업 기록: ${activity.cloudsError}`)

  // 번호가 이 저장소의 것으로 확실한 항목만 번호와 상태를 본다
  const mine = (item: BoardItem): boolean => local.has(String(item.id)) && activity.rowsOf(item) === "own" && !boardWorkerRows(item).some(activity.foreign)
  const looks = items.map((item) => {
    const own = mine(item)
    const rawSteps = itemSteps(item)
    const bare = scope.bare(item, rawSteps)
    const steps = withLocalPrScope(rawSteps, bare)
    const stageSteps = eventNumbers(item)
    const ignored = ignoredPrs(repo, item, links)
    const skipPrs = new Set([...undonePrs(item), ...ignored])
    const outside = stepsOf(item as Item).outside
    const interim = own ? outside.filter(({ line }) => !line.done && line.text.startsWith(INTERIM)) : []
    // 사건 단계(stages 의 번호와 줄 앞 [merge] 같은 표시)는 그 사건이 끝낸다
    const open = steps.filter((step) => !step.done).sort((a, b) => a.number - b.number)
    const plain = open.filter((step) => !stageSteps.has(step.number) && stageTag(step.text) === null)
    const tagged = plain.flatMap((step) => {
      const tag = parseEventTag(step.text)
      return tag && !ignored.has(tag.pr) ? [{ step, pr: Number(tag.pr), event: tag.event }] : []
    })
    const linked = linkedPrs(item, skipPrs)
    // 동기화가 PR 을 찾아 이을 자리. 꼬리표가 있는 항목에는 잇지 않는다
    const base = baseTarget(activity, item, skipPrs)
    const targets = own && settles(item) && (isFeatureItem(item) || taggedItemSteps(item).length === 0) ? [...rowTargets(activity, item), ...(base ? [base] : [])] : []
    const places = new Map<number, string[]>()
    const note = (numbers: number[], place: string) => numbers.forEach((n) => places.set(n, [...(places.get(n) ?? []), place]))
    if (own) {
      const at = (step: BoardStep) => `${item.id} ${step.number}번`
      note(linked.map(Number), `${item.id} 의 PR`)
      if (bare === "local") for (const step of plain) note(refsIn(step.text), at(step))
      for (const { step, pr } of tagged) note([pr], at(step))
      for (const { line } of interim) note(refsIn(line.text), `${item.id} 의 중간 과정`)
    }
    const undone = prNumbers(item["auto-undone"])
    const scoped = scopedSteps(item, plain, bare, scope.defaultHost, (pr) => prRepositoryKey(pr) === scope.currentKey() && (ignored.has(pr.number) || undone.has(pr.number)))
    reader.collect?.(
      item,
      [...places.keys()],
      targets.map((t) => t.branch),
      scoped.rows.flatMap(({ targets }) => targets),
    )
    return { item, own, steps, open, plain, tagged, ignored, skipPrs, linked, targets, interim, places, scoped, bare }
  })
  reader.readHeads(looks.flatMap(({ targets }) => targets.map(({ branch }) => branch)))
  for (const branch of new Set(looks.flatMap(({ targets }) => targets.map((one) => one.branch)))) {
    const ids = looks.filter(({ targets }) => targets.some((one) => one.branch === branch)).map(({ item }) => item.id)
    if (reader.heads.get(branch) === null) unread.push(`브랜치 ${branch} 의 PR (${ids.join(", ")})`)
  }
  reader.read(looks.flatMap(({ places }) => [...places.keys()]))
  const { refs } = reader
  const missing = new Map<number, string[]>()
  for (const { places } of looks) for (const [n, at] of places) if (!refs.has(n)) missing.set(n, [...(missing.get(n) ?? []), ...at])
  for (const [n, at] of [...missing].sort(([a], [b]) => a - b)) unread.push(`#${n} 의 상태 (${[...new Set(at)].join(", ")})`)

  const report: AuditReport = {
    applied: false,
    user: [],
    blocking: [],
    doing: [],
    fixes: [],
    candidates: [],
    unread,
    failed: [],
    overwrites: [],
    skipped: looks.flatMap(({ item, own }) => (own ? [] : [String(item.id)])),
  }
  const plans: Plan[] = []
  const scopedWaits = new Map<string, ScopedPr>()
  const unknownWaits = new Set<string>()
  for (const look of looks) {
    const { item, own, open, plain, tagged, ignored, skipPrs, linked, targets, interim, scoped, bare, steps } = look
    const id = String(item.id)
    const title = String(item.title ?? id)
    const lineOf = (text: string): number | null => allLines(item as Item).findIndex((line) => line.text === text) + 1 || null
    const rowOf = (step: BoardStep): Row => ({ id, title, step: step.number, line: lineOf(step.text), text: step.text })
    const suggest = (kind: CandidateKind, reason: string, step: BoardStep | null = null, line: number | null = null, text = step?.text ?? title, next: string | null = null) =>
      report.candidates.push({ id, kind, reason, step: step?.number ?? null, line: line ?? (step ? lineOf(step.text) : null), text, next })
    for (const step of scoped.unknown) {
      unread.push(`${id} ${step.number}번: PR 저장소를 모름. 소유자/저장소#번호 또는 PR 주소를 적는다`)
      if (stepMergeWait(step)) unknownWaits.add(`${id}:${step.number}`)
    }
    for (const { step, targets, action } of scoped.rows) {
      for (const pr of targets) {
        const key = scopedPrKey(pr)
        if (action?.key === key && stepMergeWait(step)) scopedWaits.set(`${id}:${step.number}`, pr)
        const read = reader.readScoped(pr, scope.currentHost)
        if ("error" in read) {
          if (read.error) unread.push(`${id} ${step.number}번 ${key}: ${read.error}`)
        } else if (read.state !== "OPEN") {
          const reason = `PR ${key} ${read.state === "MERGED" ? "머지됨" : "머지 없이 닫힘"}`
          suggest(read.state === "MERGED" && action?.key === key ? "sync" : "ended", reason, step)
        }
      }
    }

    // 동기화가 먼저 할 것
    const waiting: string[] = []
    const linking = new Set<string>()
    // 동기화가 먼저 할 것이 동기화한 뒤에도 남을 때 푸는 명령
    const unsure = new Set<string>()
    for (const target of targets) {
      const prs = reader.heads.get(target.branch) ?? null
      if (prs === null) {
        waiting.push(`브랜치 ${target.branch} 의 PR 을 읽지 못했다`)
        continue
      }
      if (target.row && isStageRow(target.row) && activity.cloudsError !== null) {
        waiting.push(`클라우드 작업 기록을 읽지 못해 브랜치 ${target.branch} 의 PR 을 이을지 모른다`)
        continue
      }
      const found = prToLink(item, target, { opened: prs.filter((pr) => pr.state === "OPEN"), merged: () => prs.find((pr) => pr.state === "MERGED"), skipPrs, ignored, jobs: () => cloudRecords(repo) })
      if (!found) continue
      waiting.push(`브랜치 ${target.branch} 의 PR #${found.number} 이 연결되지 않았다`)
      const pr = String(found.number)
      const assigned = target.row?.["feature-steps"] || target.row?.["pr-row"]
      if (assigned) linking.add(pr)
      // 다른 worker 줄에 걸린 PR 도 단계를 정하지 못하면 동기화가 연결을 저장하지 않는다
      if (found.state === "MERGED" && (assigned || boardWorkerRows(item).some((row) => row !== target.row && prNumbers(row.pr).has(pr)))) unsure.add(skippedNext(id))
    }
    const stateFor = (pr: string): string | null => {
      const ref = refs.get(Number(pr))
      return ref?.kind === "pr" ? ref.state : null
    }
    // 연결된 머지와 상관없이 동기화가 끝낼 단계
    const happened: string[] = []
    const ending = new Set<number>()
    for (const { step, pr, event } of own ? tagged : []) {
      const ref = refs.get(pr)
      if ((event === "merge" && prNumbers(item["auto-undone"]).has(String(pr))) || ref?.kind !== "pr") continue
      if (tagReached(event, ref.state)) {
        happened.push(`${step.number}번 단계의 사건(#${pr} ${event})이 일어났다`)
        ending.add(step.number)
      } else if (ref.state === "CLOSED") suggest("ended", `기다리는 ${endedText(pr, ref)}`, step)
    }
    for (const step of own ? plain : []) {
      const mark = parseStepMark(step.text)
      const at = mark?.mark === "wait" ? waitTimeMs(mark.condition) : null
      if (at === null || at > now.getTime()) continue
      happened.push(`${step.number}번 단계가 기다리던 시각이 지나 대기 표시를 뗄 차례다`)
    }
    const turn = own
      ? syncTurn(item, {
          skipPrs,
          ignored,
          stateFor,
          branchFor: (pr) => refs.get(Number(pr))?.head ?? "",
          held: (pr) => requests.has(id) || finishRunning(repo, pr),
          rules,
          doneAfter,
          linking,
          ending,
          steps,
        })
      : null
    const merges = turn?.kind === "merge" ? turn.merges : []
    // 확실히 반영할 머지만 그 PR 을 가리키는 단계를 후보에서 뺀다
    const merged = new Set(merges.flatMap(({ pr, reflects }) => (reflects === "yes" ? [Number(pr)] : [])))
    waiting.push(...merges.flatMap(({ pr, reflects }) => (reflects === "no" || linking.has(pr) ? [] : [`연결된 PR #${pr} 의 머지를 동기화가 반영할 차례다`])))
    for (const { prs, behind, reason, next } of stuckMerges(item, merges))
      suggest(
        "stuck",
        `연결된 PR ${numbered(prs)} 가 머지됐지만 ${reason} 동기화가 반영하지 않는다${behind.length ? `. 그동안 뒤 번호의 PR ${numbered(behind)} 머지도 반영되지 않는다` : ""}`,
        null,
        null,
        title,
        next,
      )
    // 머지가 끝낼 단계인데 동기화가 끝내지 않거나 끝낼지 모르는 것
    const passed = new Set(merges.flatMap(({ steps }) => steps))
    for (const { pr, steps } of merges) for (const step of open.filter(({ number }) => steps.includes(number))) suggest("ended", `PR #${pr} 머지됨. 그 머지가 끝낼 단계다`, step)
    if (own && turn === null && stagesOf(item) && taggedItemSteps(item).length === 0) {
      const closes = (pr: string) => openPrOps(id, item, itemSteps(item), pr, doneAfter).map((op) => (op.kind === "step" ? op.number : ""))
      for (const pr of linked.filter((one) => stateFor(one) === "OPEN")) waiting.push(...closes(pr).map((number) => `열린 PR #${pr} 가 끝낼 ${number}번 단계가 남았다`))
    }
    waiting.push(...happened)
    for (const merge of merges) if (merge.reflects === "maybe" && merge.why !== "linking") unsure.add(mergeNext(item, merge))
    if (waiting.length) suggest("sync", waiting.join(", "), null, null, title, unsure.size ? `동기화한 뒤에도 남으면 ${[...unsure].join(" ")}` : null)

    const ops: BoardOp[] = []
    const fixes: Fix[] = []
    const copy: Board = { items: [structuredClone(item) as Item] }
    // 사본에 먼저 해 본다. 보드가 거절하거나 줄을 끝내면 항목 상태까지 바뀌는 고침은 하지 않는다
    const tryOps = (more: BoardOp[], fix: Omit<Fix, "id">): boolean => {
      const trial = structuredClone(copy)
      if (!more.every((op) => applyOp(op, trial, now).ok) || (fix.kind !== "status" && trial.items[0].status !== item.status)) return false
      copy.items = trial.items
      ops.push(...more)
      fixes.push({ id, ...fix })
      return true
    }

    for (const { mark, line } of interim) {
      const found = refsIn(line.text).map((n) => [n, refs.get(n)] as const)
      // 번호가 없으면 어느 PR 의 것인지 몰라 항목의 PR 이 모두 끝났을 때 알리기만 한다
      const checked = found.length ? found : linked.map((pr) => [Number(pr), refs.get(Number(pr))] as const)
      if (checked.length === 0 || !checked.every(([, ref]) => ended(ref))) continue
      const reason = checked.map(([n, ref]) => endedText(n, ref!)).join(", ")
      const only = interimPrs(line.text)
      const sure = only !== null && only.every((n) => refs.get(n)?.kind === "pr" && ended(refs.get(n)))
      if (sure && tryOps([{ kind: "mark", id, number: mark }], { kind: "interim", step: null, line: mark, text: `${line.text} (${reason})` })) continue
      suggest("ended", found.length > 0 && only === null ? `${reason}. 이 PR 의 일만 적은 줄인지 확실하지 않다` : reason, null, mark, line.text)
    }

    const settling = own && settles(item) && (item.status === "doing" || item.status === "wait")
    const settled = settling && waiting.length === 0 && (turn === null || (turn.kind === "merge" && turn.settles))
    const unmarked = new Map<number, string>()
    const waited = settling && activity.autoAdvance !== null ? waitedPrs(activity, item, ignored, steps) : []
    const freed = waited.filter(({ pr }) => refs.get(Number(pr))?.state === "MERGED")
    // 동기화를 기다리는 항목의 풀린 대기는 그 동기화가 이어서 뗀다
    const held = new Set(waiting.length === 0 ? [] : freed.map(({ step }) => step.number))
    for (const { step, pr } of settled ? freed : []) {
      const { text, ops: freeing } = withoutWait(id, step)
      if (tryOps(freeing, { kind: "wait", step: step.number, line: lineOf(step.text), text: `PR #${pr} 가 머지돼 대기 표시를 뗀다: ${text}` })) unmarked.set(step.number, text)
    }

    for (const step of plain) {
      if (unmarked.has(step.number) || held.has(step.number)) continue
      const refsHere = own && bare === "local" ? refsIn(step.text).filter((n) => !merged.has(n) && ended(refs.get(n))) : []
      if (refsHere.length) {
        suggest("ended", `가리키는 ${refsHere.map((n) => endedText(n, refs.get(n)!)).join(", ")}`, step)
        continue
      }
      const mark = parseStepMark(step.text)
      if (mark?.mark !== "wait" || parseEventTag(step.text) || isUserWait(mark.condition) || waitTimeMs(mark.condition) !== null) continue
      const pr = mergeWaitPr(step)
      if (pr !== null) {
        if (own && refs.get(Number(pr))?.kind === "issue") suggest("wait", `#${pr} 은 PR 이 아니라 이슈라 머지로 풀리지 않는다`, step)
        continue
      }
      if (stepMergeWait(step)) continue
      const event = waitEventOf(mark.condition)
      if (event !== null) {
        if (own && events !== null && !Object.hasOwn(events, event)) suggest("wait", `사건 ${event} 이 설정 board.wait_events 에 없다`, step)
        continue
      }
      suggest("wait", mark.condition === null ? "기다리는 조건이 적혀 있지 않다" : "조건이 PR 머지, 시각, 등록한 사건이 아니라 저절로 풀리지 않는다", step)
    }

    // 상태는 걸린 PR 이 머지됐는지에 달렸다. 하나라도 읽지 못했으면 고치지 않는다
    if (
      settled &&
      scoped.unknown.length === 0 &&
      scoped.rows.every(({ targets }) => targets.every((pr) => "state" in reader.readScoped(pr, scope.currentHost))) &&
      [...linked, ...waited.map(({ pr }) => pr), ...tagged.map(({ pr }) => pr)].every((pr) => refs.has(Number(pr)))
    ) {
      const snapshot = (pr: string): PrSnapshot => {
        const ref = refs.get(Number(pr))
        return ref?.kind === "pr" ? { state: ref.state, draft: ref.draft } : { state: null, draft: false }
      }
      const openPrs = () =>
        tagged.flatMap(({ pr }) => {
          const ref = refs.get(pr)
          return ref?.kind === "pr" && ref.state === "OPEN" ? [{ number: pr, headRefName: ref.head }] : []
        })
      const next = itemActivity(activity, item, { skipPrs, ignored, snapshot, unmarked, emptied: false, openPrs }).status
      if (next !== null) {
        const why = next === "wait" ? "열린 단계가 모두 기다리는 단계이고 도는 작업과 열린 PR 이 없다" : "할 수 있는 단계나 도는 작업, 열린 PR 이 있다"
        tryOps([{ kind: "set", id, status: next }], { kind: "status", step: null, line: null, text: `${item.status} -> ${next}: ${why}` })
      }
    }
    if (ops.length) plans.push({ item: item as Item, ops, fixes })
    report.fixes.push(...fixes)
    if (ops.length) report.overwrites.push(...overwritten(item as Item))

    const since = Date.parse(String(item.stepAt ?? item.createdAt ?? ""))
    const days = Math.floor((now.getTime() - since) / DAY_MS)
    if (days >= OLD_DAYS) suggest("old", `${days}일 동안 상태와 단계가 바뀌지 않았다`)

    if (item.status === "decide") {
      const lines = allLines(item as Item).flatMap((line, index): Row[] => (line.done ? [] : [{ id, title, step: null, line: index + 1, text: line.text }]))
      report.user.push(...(lines.length ? lines : [{ id, title, step: null, line: null, text: title }]))
    } else {
      // 앞 단계가 끝나야 할 수 있는 것은 아직 사용자가 할 것이 아니다
      const ahead = open.filter(({ number }) => !passed.has(number))
      const later = ahead.findIndex((step) => {
        const mark = parseStepMark(step.text)
        return mark?.mark !== "ask" && !(mark?.mark === "wait" && isUserWait(mark.condition))
      })
      report.user.push(...ahead.slice(0, later < 0 ? ahead.length : later).map(rowOf))
    }
    if (item.status === "doing") {
      const progress = progressOf(item as Item)
      // 기다리는 단계 뒤에 지금 할 수 있는 단계가 있으면 그것을 보인다
      const at = open.find((step) => parseStepMark(step.text)?.mark !== "wait") ?? open[0]
      const current = at ? rowOf(at) : { id, title, step: null, line: null, text: title }
      report.doing.push({ ...current, progress: progress && `${progress[0]}/${progress[1]}` })
    }
  }

  // 한 묶음으로 보이게 다른 후보 뒤에 모아 넣는다. 글만 보므로 다른 저장소의 작업이 있는 항목도 본다
  for (const { item, plain } of looks) {
    for (const step of plain) {
      const mark = parseStepMark(step.text)
      if (mark?.mark !== "wait" || !isDateCondition(mark.condition) || waitBases(step.text).length > 0) continue
      const line = allLines(item as Item).findIndex((one) => one.text === step.text) + 1 || null
      report.candidates.push({ id: String(item.id), kind: "late", reason: "이유 없이 날짜를 기다린다", step: step.number, line, text: step.text, next: null })
    }
  }

  const scopedByRepo = new Map<string, ScopedPr>()
  const causes = waitCauses(items).map((cause) => {
    const key = `${cause.id}:${cause.step}`
    const scoped = scopedWaits.get(key)
    if (scoped) {
      const repo = prRepositoryKey(scoped)
      scopedByRepo.set(scopedPrKey(scoped), scoped)
      return { ...cause, kind: "pr", pr: Number(scoped.number), repo, text: `PR ${scopedPrKey(scoped)} 머지` }
    }
    if (unknownWaits.has(key)) return { ...cause, kind: "text", text: `${cause.text} (저장소를 모름)` }
    return cause
  })
  for (const { cause, waits } of groupCauses(causes, repo)) {
    const pr = cause.kind === "pr" ? cause.pr : null
    const here = pr !== null && !cause.repo
    const scoped = scopedByRepo.get(`${cause.repo}#${pr}`)
    const snapshot = scoped && reader.readScoped(scoped, scope.currentHost)
    const place = pr !== null && cause.repo && !scoped ? `${basename(cause.repo)} ` : ""
    report.blocking.push({
      kind: cause.kind,
      text: place + cause.text,
      pr,
      state: here ? (refs.get(pr)?.state ?? null) : snapshot && "state" in snapshot ? snapshot.state : null,
      holders: here ? looks.flatMap(({ item, own }) => (own && prNumbers(item.pr).has(String(pr)) ? [String(item.id)] : [])) : [],
      waits,
    })
  }
  return { report, plans }
}

const numbered = (prs: string[]): string => prs.map((pr) => `#${pr}`).join(", ")
const boardSet = (id: string): string => `node <플러그인 폴더>/extensions/work-board/bin/board.ts set ${id}`
const skippedNext = (id: string): string => `orch board sync 가 낸 BOARD-SYNC-SKIP ${id} 줄대로 단계나 PR 줄을 고친다.`
const mergedWith = (item: BoardItem, prs: string[]): string => [...new Set([...prNumbers(item["merged-pr"]), ...prs])].join(", ")

// 머지 하나를 사람이 푸는 명령. tagged 와 blocked 는 항목마다 한 명령으로 풀어 아래 stuckMerges 가 낸다
function mergeNext(item: BoardItem, { pr, why, steps }: MergeTurn): string {
  const id = String(item.id)
  if (why === "unjudged") {
    const close = steps.map((number) => `orch board step ${id} ${number} done`).join(", ")
    return `${close ? `${close} 으로 머지 단계를 끝내고, ` : ""}${boardSet(id)} --merged-pr "${mergedWith(item, [pr])}" 로 머지를 적는다.`
  }
  if (why === "feature") return skippedNext(id)
  return `맞는 줄에 orch board pr-row ${id} <번호> --move ${pr} --merged 로 건다. 이 항목과 관계없는 PR 이면 orch board ignore ${id} ${pr} 로 뺀다.`
}

// 동기화가 반영하지 않는 머지와 푸는 명령. worker 줄에 걸리지 않은 머지는 pr 칸을 통째로 고쳐 풀므로 한 명령으로 묶는다. PR 마다 내면 뒤 명령이 앞 명령을 되돌린다.
// behind 는 그 머지를 풀어야 차례가 오는 뒤 번호의 머지다
function stuckMerges(item: BoardItem, merges: MergeTurn[]): { prs: string[]; behind: string[]; reason: string; next: string }[] {
  const id = String(item.id)
  const of = (why: MergeTurn["why"]) => merges.filter((one) => one.why === why).map(({ pr }) => pr)
  const [tagged, behind] = [of("tagged"), of("blocked")]
  const single = merges.flatMap((merge) => {
    if (merge.reflects !== "no" || (merge.why !== "unlinked" && merge.why !== "unjudged")) return []
    const reason = merge.why === "unlinked" ? "어느 PR 줄에도 걸리지 않아" : "마지막 PR 인지 판정할 수 없어"
    return [{ prs: [merge.pr], behind: [], reason, next: mergeNext(item, merge) }]
  })
  if (tagged.length === 0) return single
  const rest = [...prNumbers(item.pr)].filter((one) => !tagged.includes(one)).join(", ")
  const next =
    `이 PR 로 끝난 단계는 orch board step ${id} <번호> done 으로 끝내고, ${boardSet(id)} --pr "${rest}" --merged-pr "${mergedWith(item, tagged)}" 로 머지를 적는다.` +
    (behind.length ? ` 그다음 orch board sync 로 PR ${numbered(behind)} 을 반영한다.` : "")
  return [...single, { prs: tagged, behind, reason: "어느 worker 줄에도 걸리지 않아", next }]
}

function overwritten(item: Item): AuditReport["overwrites"] {
  const record = item["auto-undo"]
  if (!isObject(record) || record.kind === "audit") return []
  return [{ id: String(item.id), kind: String(record.kind), pr: String(record.pr) }]
}

// 항목마다 따로 쓴다. 한 항목이 그 사이 바뀌었어도 나머지는 고친다
export function applyPlans(file: string, plans: Plan[], stamp: string, deadline?: number): Pick<AuditReport, "fixes" | "failed" | "overwrites"> {
  const fixes: Fix[] = []
  const failed: AuditReport["failed"] = []
  const overwrites: AuditReport["overwrites"] = []
  for (const { item, ops, fixes: planned } of plans) {
    if (deadline !== undefined && Date.now() >= deadline) {
      failed.push({ id: String(item.id), reason: "실행 시한" })
      continue
    }
    const { result } = writeBoard(
      file,
      (board) => {
        const current = find(board, item.id as string)
        if (current && isDeepStrictEqual(current, item)) return withAutoOps(ops, `audit:${stamp}`)
        return { refuse: { kind: "retry-later", message: "조사하는 사이 항목이 바뀌어 고치지 않았다" } }
      },
      deadline === undefined ? {} : { waitMs: Math.max(0, Math.min(5000, deadline - Date.now())) },
    )
    if (result.ok) {
      fixes.push(...planned)
      overwrites.push(...overwritten(item))
    } else failed.push({ id: String(item.id), reason: result.refusal.message })
  }
  return { fixes, failed, overwrites }
}

const short = (text: string): string => (text.length > TEXT_WIDTH ? `${text.slice(0, TEXT_WIDTH - 1)}…` : text)
// 단계 글은 번호로 시작하므로 따로 적지 않는다. 번호 없는 줄은 orch board mark 에 그대로 넣을 이름(L3)을 적는다
const placed = ({ line, step, text }: Pick<Row, "line" | "step" | "text">): string => (step === null && line !== null ? `L${line} ${short(text)}` : short(text))
const STATE_TEXT: Record<string, string> = { OPEN: "열림", MERGED: "머지됨", CLOSED: "닫힘" }
const FIX_TEXT: Record<FixKind, string> = { interim: "중간 과정 끝냄", wait: "대기 풀림", status: "상태" }
const AUTO_TEXT: Record<string, string> = { merge: "머지 반영", link: "PR 연결", check: "확인 통과" }
const CANDIDATE_NEXT: Record<CandidateKind, [name: string, next: string | null]> = {
  // 푸는 명령은 후보마다 다르다(stuckMerges). 지금의 칸 값으로 만든 명령이라 동기화보다 먼저 안내한다. 동기화가 먼저 칸을 바꾸면 그 값을 되돌린다
  stuck: ["반영되지 않는 머지", null],
  sync: ["동기화 전", "orch board sync 로 반영한 뒤 orch board audit 를 다시 부른다"],
  ended: ["끝난 번호", "일이 끝났으면 orch board step <항목> <번호> done, 할 일이 남았으면 text 로 글을 고친다. L3 처럼 적힌 줄은 orch board mark <항목> L3 으로 끝낸다"],
  wait: ["풀리지 않는 대기", '풀렸으면 orch board step <항목> <번호> done, 아니면 wait "<조건>" 으로 PR 머지, 시각, 사건을 적는다'],
  old: ["오래된 항목", "실제로 하고 있는지 확인해 상태와 단계를 고친다"],
  late: [
    "이유 없는 날짜 대기",
    '날짜 대기는 그때만 할 수 있거나 아무도 알려 주지 않는 일에만 둔다. 둘 다 아니면 지금 확인하거나 확인 없이 orch board step <항목> <번호> done 으로 끝내고, 규칙이면 설정이나 지침에 옮긴다. 지금 할 일이 남았으면 plain 으로 표시를 뗀다. 기준에 맞으면 orch board step <항목> <번호> wait "<날짜>" 에 --only-then 이나 --no-alert "<이유>" 를 붙인다',
  ],
}

function groupWaits(waits: Blocking["waits"]): string {
  const byItem = new Map<string, number[]>()
  for (const { id, step } of waits) byItem.set(id, [...(byItem.get(id) ?? []), ...(step === null ? [] : [step])])
  return [...byItem].map(([id, steps]) => [id, ...steps.map((step) => `${step}번`)].join(" ")).join(", ")
}

export function auditText(report: AuditReport): string[] {
  const { applied, user, blocking, doing, fixes, candidates, unread, failed, overwrites, skipped } = report
  const fixName = applied ? "고침" : "고칠 것"
  const lines = [`BOARD-AUDIT 사용자 ${user.length}, 막힘 ${blocking.length}, 진행 ${doing.length}, ${fixName} ${fixes.length}, 후보 ${candidates.length}, 읽지 못함 ${unread.length}`]
  const section = (name: string, rows: string[]) => lines.push(`${name} ${rows.length}`, ...rows.map((row) => `  ${row}`))
  section(
    "사용자가 할 것",
    user.map((row) => `${row.id} "${short(row.title)}": ${placed(row)}`),
  )
  section(
    "막고 있는 것",
    blocking.map(({ text, state, holders, waits }) => {
      const about = [state === null ? "" : STATE_TEXT[state], holders.length ? `항목 ${holders.join(", ")}` : ""].filter(Boolean).join(", ")
      return `${short(text)}${about ? ` (${about})` : ""} <- ${groupWaits(waits)}`
    }),
  )
  section(
    "진행 중",
    doing.map((row) => `${row.id} "${short(row.title)}"${row.progress ? ` ${row.progress}` : ""}${row.step === null ? "" : `: ${short(row.text)}`}`),
  )
  section(applied ? "이번에 정리한 것" : "정리할 것", [
    ...fixes.map((fix) => `${fixName} ${fix.id} ${FIX_TEXT[fix.kind]}: ${short(fix.text)}`),
    ...overwrites.map(({ id, kind, pr }) => `되돌리기 기록 ${id}: ${applied ? "" : "고치면 "}앞선 ${AUTO_TEXT[kind] ?? kind}(PR #${pr})은 더 되돌릴 수 없다`),
    ...failed.map(({ id, reason }) => `고치지 못함 ${id}: ${reason}`),
    ...candidates.map((one) => `후보 ${one.id} ${CANDIDATE_NEXT[one.kind][0]}: ${one.reason}${one.step === null && one.line === null ? "" : `: ${placed(one)}`}`),
    ...unread.map((what) => `읽지 못함 ${what}`),
  ])
  if (skipped.length) lines.push(`다른 저장소의 작업이 있어 번호와 상태를 보지 않은 항목: ${skipped.join(", ")}`)
  if (!applied && fixes.length) lines.push(withNext("고칠 것은 확실한 것만이다", "orch board audit --apply"))
  if (applied && fixes.length) lines.push("되돌리기: orch board undo <항목>")
  for (const kind of Object.keys(CANDIDATE_NEXT) as CandidateKind[]) {
    const [name, next] = CANDIDATE_NEXT[kind]
    const found = candidates.filter((one) => one.kind === kind)
    if (found.length && next !== null) lines.push(withNext(`후보(${name})`, next))
    for (const one of found) if (one.next !== null) lines.push(withNext(`후보 ${one.id}(${name})`, one.next))
  }
  if (failed.length) lines.push(withNext("고치지 못한 항목이 있다", "orch board audit --apply 를 다시 부른다"))
  return lines
}

export function main(argv: string[], now: () => Date = () => new Date()): number {
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS }).values
  } catch (e) {
    err(`${USAGE}\nboard-audit: ${(e as Error).message}`)
    return 2
  }
  if (values.help) {
    out(boardHelp("audit", []))
    return 0
  }
  let file: string
  try {
    file = boardPath(resolve(values.repo ?? "."), values.board)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    err(`board-audit: ${e.message}`)
    return 2
  }
  // 아침 정리처럼 보드가 있는 저장소를 기준으로 본다
  const repo = boardRepo(resolve(values.repo ?? "."), file)
  if (values.apply) {
    const guard = guardWrite(repo, "board audit --apply", values["not-main"])
    if (guard.code !== 0) return guard.code
  }
  if (!existsSync(file)) {
    out(values.json ? "null" : "보드가 없어 건너뛴다")
    return 0
  }
  let report: AuditReport
  try {
    const at = now()
    const reader = new Reader(repo)
    const first = audit(repo, file, reader, at)
    report = first.report
    if (values.apply) {
      const done = applyPlans(file, first.plans, localIso(at))
      // 묶음은 고친 뒤의 보드로 다시 만든다
      report = { ...(done.fixes.length ? audit(repo, file, reader, at).report : report), ...done, applied: true }
    }
  } catch (e) {
    err(`board-audit: 보드를 조사하지 못했다: ${file}: ${(e as Error).message}`)
    return 1
  }
  if (values.json) out(JSON.stringify(report))
  else auditText(report).forEach(out)
  return report.failed.length ? 1 : 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
