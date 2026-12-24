// 머지한 PR 이나 PR 없는 보고를 기능 항목에 반영할 보드 명령을 정한다. 보드 맞추기, PR 마무리가 함께 쓴다.
//   - 기능 단계 worker 줄(feature-steps)이 맡은 PR 은 기존대로 단계를 끝낸다(feature-advance)
//   - 그 단계가 설계 단계면 머지 커밋의 「PR 나눔」 표를 읽어 같은 명령에 PR 줄 생성을 담는다(--pr-rows, --design)
//     표가 깨졌거나 머지 커밋을 읽지 못하면 { problem } 을 돌려준다. 부르는 쪽이 이유를 알리고 다음 실행에서 다시 읽는다
//   - PR 줄에 걸린 PR 은 줄 머지로 반영한다(pr-row-merge)
//   - PR 나눔 표보다 먼저 띄운 구현 worker 의 PR(계획 단계 worker 안에서 연 첫 PR)은 그 단계의 PR 나눔 번호나 브랜치의 -prN 줄에 걸고 머지로 반영한다(stageRowMerge).
//     줄을 고를 근거가 없으면 걸지 않고 { problem } 으로 알린다
//   - PR 줄이 없는 항목의 마지막 구현 단계는 같은 단계의 다른 worker 줄이 머지 전이거나 뒤 PR 이 남았으면(laterPr) 닫지 않고 머지만 적는다
//     (core/feature-stages.ts 의 implementationHold). 구현 PR 이 여럿인 기능에서 첫 PR 머지가 verify 로 넘기지 않게 한다
//   - 걸린 단계가 이미 끝났거나 어긋난 PR(core/merge-stage.ts 의 mergeStageHold)은 머지만 적는다. 두 경로가 changedFiles, stageHoldLine, mergedOnlyOp 를 함께 쓴다
// 계약은 docs/features/board/board-feature-pr-rows/design.md 의 「머지 반영」 이 소유한다

import type { BoardOp } from "../../../../../modules/work-board/ops.ts"
import { addRowPr, applyTable, branchRowNumber, hasPrRows, hiddenStageLine, mergeRowPr, prRowsOf, rowsItemDone, rowsOfPr } from "../../../../../modules/work-board/pr-rows.ts"
import { featureMergePlan, featureStageOfLine, implementationHold, isFeatureItem } from "../../core/feature-stages.ts"
import { prNumbers, type BoardItem, type BoardStep } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import type { ChangedFile, MergeStageHold } from "../../core/merge-stage.ts"
import { isObject } from "../../core/json.ts"
import { withNext } from "../help/next.ts"
import { autoAdvanceOf } from "../../core/auto-advance.ts"
import { ConfigError, loadConfig } from "../config.ts"
import { ignoredPrs } from "./board-unmatched.ts"
import { designNewer, designTable } from "./design-table.ts"
import { github, jsonResult } from "../github/port.ts"
import { mainCheckout } from "../git.ts"

export type FeatureAdvance = {
  // 보드에 쓸 동작. 잠금 안의 계획 함수가 지금 줄로 다시 계산하므로 지문(guard)을 두지 않는다
  op: BoardOp
  done: number[]
  add: string | null
  status: "doing" | "done"
  lastStage: boolean
  feature: string | null
  featureUnknown: boolean
  // 이 반영이 PR 줄을 만들거나 맞추는가, 줄 머지인가
  rows?: "apply" | "merge"
}
export type AdvanceProblem = { problem: string }

// 다음 단계 줄의 표시를 정하는 설정 board.auto_advance. 읽지 못하면 사용자에게 묻는 [ask] 로 두고 반영은 막지 않는다
export function followAuto(repo: string): boolean {
  try {
    return autoAdvanceOf(loadConfig(repo))
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return false
  }
}

export const advanceProblem = (plan: FeatureAdvance | AdvanceProblem | null): plan is AdvanceProblem => plan !== null && "problem" in plan

// PR 이 바꾼 파일(mergeStageHold 의 입력). 읽지 못하면 null 이고 막지 않는다
export function changedFiles(repo: string, pr: string): ChangedFile[] | null {
  const got = jsonResult<{ files?: unknown }>(github().pulls.viewJson(pr, "files", { cwd: repo, lookup: "pr-files" }))
  return got.ok && Array.isArray(got.data?.files) ? got.data.files.filter((file): file is ChangedFile => isObject(file) && typeof file.path === "string") : null
}

// 단계를 끝내지 않고 머지만 기록할 때 코디네이터가 볼 줄
export function stageHoldLine(id: string, pr: string, hold: MergeStageHold): string {
  const where = hold.steps.join(",")
  if (hold.kind === "closed")
    return withNext(`BOARD ${id} merge-not-advanced PR #${pr} 걸린 단계 ${where} 가 이미 끝나 다음 단계로 넘기지 않는다`, `orch board show ${id} 로 다음 단계를 확인하고 빠졌으면 add-step 한다`)
  return `BOARD-SYNC-SKIP ${id} stage-mismatch: PR #${pr} 은 기능 spec 을 새로 만든 PR 인데 worker 줄이 단계 ${where}(${hold.owned.join(",") || "-"})를 가리킨다. 그 단계를 끝내지 않고 머지만 기록한다. 이 PR 로 끝난 단계면 orch board step ${id} <번호> done 으로 끝낸다`
}

// 단계는 그대로 두고 PR 을 pr 칸에서 merged-pr 로 옮긴다. 다음 틱에 다시 판정하지 않게 한다
export function mergedOnlyOp(item: BoardItem, pr: string): BoardOp {
  const remaining = [...prNumbers(item.pr)].filter((one) => one !== pr).join(", ")
  return { kind: "set", id: item.id, fields: { pr: remaining, "merged-pr": [...new Set([...prNumbers(item["merged-pr"]), pr])].join(", ") } }
}

// 이 반영으로 끝나는 항목을 닫을지(finish)를 부른 쪽의 판정대로 담은 동작. 닫지 않으면 단계와 줄은 끝내고 항목은 doing 으로 둔다.
// 닫지 않아도 마지막 단계의 기록(final)은 남긴다. 다음 board-sync 가 이 기록으로 기능이 끝난 것을 알고 닫는다.
// PR 줄이 있는 항목은 보드 저장소가 줄로 상태를 다시 정하므로 판정을 settle 로 함께 넘긴다
export function settledOp({ op, status }: FeatureAdvance, finish: boolean): BoardOp {
  if (status !== "done" || (op.kind !== "feature-advance" && op.kind !== "pr-row-merge")) return op
  if (finish) return { ...op, settle: "done" as const }
  if (op.kind === "pr-row-merge") return { ...op, settle: "doing" as const }
  return { ...op, status: "doing", settle: "doing" as const }
}

// 줄이 모두 머지됐고 남는 단계가 없으면 done 이다. closing 은 이번 반영이 끝낼 단계 번호다.
// 끝나지 않은 단계만 세므로 끝남 여부(false)를 넘긴다. PR 줄이 모두 머지된 뒤 남은 기능 verify, docs-consolidate 를 보드 명령과 같이 센다.
// 숨기면 PR 마무리가 이 상태로 요청 완료와 지시서 정리를 한다
function rowsStatus(item: Record<string, unknown>, steps: BoardStep[], closing: number[]): "doing" | "done" {
  return rowsItemDone(item, steps.filter((step) => !step.done && !closing.includes(step.number) && !hiddenStageLine(item, step.text, false)).length) ? "done" : "doing"
}

// laterPr 은 머지 마무리의 마지막 PR 판정이 뒤 PR 이 남았다고 했는가다. 마지막 구현 단계를 닫으려 할 때만 부른다
export function featureAdvance(
  repo: string,
  item: BoardItem,
  steps: BoardStep[],
  source: string | { report: string },
  { laterPr }: { laterPr?: () => boolean } = {},
): FeatureAdvance | AdvanceProblem | null {
  const pr = typeof source === "string" ? source : null
  if (!isFeatureItem(item) || (pr && prNumbers(item["merged-pr"]).has(pr))) return null
  const auto = followAuto(repo)
  const plan = featureMergePlan(item, steps, source, [], auto)
  if (!plan) return pr ? (rowMerge(repo, item, steps, pr) ?? stageRowMerge(repo, item, steps, pr)) : null
  const files = pr && plan.featureUnknown ? jsonResult<{ files?: { path: string; additions?: number }[] }>(github().pulls.viewJson(pr, "files", { cwd: repo })) : null
  const resolved =
    files?.ok && Array.isArray(files.data.files)
      ? featureMergePlan(
          item,
          steps,
          source,
          files.data.files.filter((file) => file.additions !== 0).map((file) => file.path),
          auto,
        )!
      : plan
  const head = { kind: "feature-advance", id: item.id, ...(typeof source === "string" ? { pr: source } : { report: source.report }), done: resolved.done.join(","), guard: {} } as const
  const tail = resolved.feature ? { feature: resolved.feature, featureRepo: mainCheckout(repo) } : {}
  const feature = typeof item.feature === "string" && item.feature ? item.feature : resolved.feature
  if (pr && resolved.design && feature) {
    const table = designTable(repo, pr, feature)
    if (table.kind === "unreadable") return { problem: `design-unreadable: ${table.reason}` }
    if (table.kind === "invalid") return { problem: `design-invalid: PR #${pr} 의 설계 문서에서 PR 나눔 표를 읽지 못했다. ${table.problems[0] ?? ""}`.trim() }
    // 이미 적용한 설계보다 옛 커밋의 표는 적용하지 않고 단계만 끝낸다
    if (table.kind === "valid" && designNewer(repo, item["pr-rows-design"], table.commit)) {
      const owner = boardWorkerRows(item).find((row) => String(row.pr) === pr && row["feature-steps"] && !row["feature-report"])
      const owned = new Set(owner?.["feature-steps"]?.split(",").map(Number))
      const combined = !hasPrRows(item) && steps.some((step) => owned.has(step.number) && featureStageOfLine(step.text)?.name === "implementation")
      const mergedPr = combined ? { row: 1, repo: mainCheckout(repo), number: Number(pr) } : undefined
      const next = structuredClone(item) as Record<string, unknown>
      applyTable(next, table.rows, table.commit, mergedPr)
      const status = rowsStatus(next, steps, resolved.done)
      return {
        ...resolved,
        add: null,
        status,
        lastStage: status === "done",
        rows: "apply",
        op: {
          ...head,
          status,
          ...tail,
          prRows: table.rows,
          design: table.commit,
          ...(mergedPr ? { prRow: String(mergedPr.row), repo: mergedPr.repo, ...(status === "done" ? { final: true } : {}) } : {}),
        },
      }
    }
  }
  if (hasPrRows(item)) {
    // PR 줄이 있는 항목은 구현 이후 단계 줄을 더하지 않고, 끝낼지는 줄로 정한다
    const status = rowsStatus(item, steps, resolved.done)
    return { ...resolved, add: null, status, lastStage: status === "done", op: { ...head, status, ...tail } }
  }
  // 항목에서 제외한 PR 이 걸린 다른 줄은 그 단계를 붙잡지 않는다. 붙잡는지 정할 때만 머지된 것과 같게 본다
  const settled = [...prNumbers(item["merged-pr"]), ...ignoredPrs(repo, item)].join(", ")
  const hold = implementationHold({ ...item, "merged-pr": settled }, steps, source, laterPr)
  if (hold) {
    const done = resolved.done.filter((number) => !hold.steps.includes(number))
    return { ...resolved, done, add: null, status: "doing", lastStage: false, op: { ...head, done: done.join(","), status: "doing", ...tail } }
  }
  const op: BoardOp = { ...head, status: resolved.status, ...(resolved.add ? { add: resolved.add } : {}), ...(resolved.lastStage ? { final: true } : {}), ...tail }
  return { ...resolved, op }
}

// PR 줄에 걸린 PR 의 머지
function rowMerge(repo: string, item: BoardItem, steps: BoardStep[], pr: string): FeatureAdvance | null {
  const root = mainCheckout(repo)
  if (rowsOfPr(item, root, Number(pr)).length === 0) return null
  const next = structuredClone(item) as Record<string, unknown>
  mergeRowPr(next, root, Number(pr))
  const status = rowsStatus(next, steps, [])
  return { done: [], add: null, status, lastStage: status === "done", feature: null, featureUnknown: false, rows: "merge", op: { kind: "pr-row-merge", id: item.id, pr, repo: root } }
}

// 표를 적용하기 전에 띄운 구현 worker 의 PR 머지. 계획 단계 worker 가 PR 나눔 표보다 먼저 첫 PR 을 열면 worker 줄은 PR 줄이 아니라 구현 단계 줄을 맡는다.
// 표가 적용되면 그 구현 단계 줄은 PR 줄에 가려 단계 목록에 없고, 줄에도 PR 이 없어 단계 반영도 줄 머지도 하지 못했다(arch-config-zone 의 PR1 #1109).
// 맡은 줄이 모두 구현 단계면 PR 나눔 번호(`기능 implementation 1/6`), 없으면 브랜치의 -prN 줄에 PR 을 걸고 머지로 적는다.
// 둘 다 없으면 줄을 추측하지 않고 { problem } 으로 알린다(PR 줄 스펙 DECISION11). 줄이 하나뿐이면 띄울 때와 같이 그 줄이다.
// 그 줄에 이미 PR 이 걸려 있으면 어느 PR 이 맞는지 모르므로 걸지 않는다
function stageRowMerge(repo: string, item: BoardItem, steps: BoardStep[], pr: string): FeatureAdvance | AdvanceProblem | null {
  const number = stageRowNumber(item, pr)
  if (number === null) return null
  if (number === "unpicked") return { problem: unpickedProblem(item.id, pr) }
  const root = mainCheckout(repo)
  const next = structuredClone(item) as Record<string, unknown>
  const target = prRowsOf(next).find((row) => row.number === number)
  if (!target || target.prs.length > 0) return null
  addRowPr(target, root, Number(pr))
  mergeRowPr(next, root, Number(pr))
  const status = rowsStatus(next, steps, [])
  return { done: [], add: null, status, lastStage: status === "done", feature: null, featureUnknown: false, rows: "merge", op: { kind: "pr-row-merge", id: item.id, pr, repo: root, row: number } }
}

export const unpickedProblem = (id: string, pr: string): string =>
  `pr-row-unpicked: 머지된 PR #${pr} 을 걸 PR 줄의 근거(설계 PR 나눔 번호, 브랜치 이름의 -prN)가 없어 걸지 않았다. orch board pr-row ${id} <번호> --move ${pr} --merged 로 맞는 줄에 건다`

// 이 PR 의 머지를 featureAdvance 가 pr-row-unpicked 로 돌려줄지. 보드 맞추기가 반영할 PR 을 고르기 전에 뺀다
export function rowUnpicked(item: BoardItem, steps: BoardStep[], pr: string): boolean {
  if (!isFeatureItem(item) || prNumbers(item["merged-pr"]).has(pr) || rowsOfPr(item, "", Number(pr)).length > 0) return false
  return stageRowNumber(item, pr) === "unpicked" && featureMergePlan(item, steps, pr, []) === null
}

// 위 stageRowMerge 가 걸 줄 번호. 근거가 없으면 unpicked, 이 경로의 PR 이 아니면 null 이다
function stageRowNumber(item: BoardItem, pr: string): number | "unpicked" | null {
  if (!hasPrRows(item)) return null
  const owner = boardWorkerRows(item).find((row) => row["feature-steps"] && !row["feature-report"] && String(row.pr) === pr)
  if (!owner) return null
  const owned = new Set(owner["feature-steps"]!.split(",").map(Number))
  const texts = ["details", "next"]
    .flatMap((key) => (Array.isArray(item[key]) ? (item[key] as unknown[]) : []))
    .map((line) => (typeof line === "string" ? line : String((line as { text?: unknown })?.text ?? "")))
    .filter((text) => owned.has(Number(/^\s*(\d+)\./.exec(text)?.[1])))
  const stages = texts.map((text) => featureStageOfLine(text))
  if (stages.length !== owned.size || !stages.every((stage) => stage?.name === "implementation")) return null
  // 파서는 차수가 없는 `기능 implementation` 도 part 1 로 채운다. 글에 `N/M` 으로 적힌 차수만 PR 나눔 번호로 쓴다.
  // 차수를 생략한 지시서를 표보다 먼저 띄우면 글이 `1/1` 이다. 줄이 둘 이상이면 이 1 도 채운 값이라 근거로 보지 않는다(lib/board/board.ts 의 partUnknown 과 같다)
  const rows = prRowsOf(item)
  const written = texts.map((text) => /기능 implementation\s+(\d+)\s*\/\s*(\d+)/.exec(text)).find((found) => found && (rows.length === 1 || Number(found[2]) > 1))?.[1]
  return (written ? Number(written) : undefined) ?? branchRowNumber(owner.branch) ?? (rows.length === 1 ? rows[0].number : undefined) ?? "unpicked"
}

// 표를 적용한 보드 명령의 결과(stdout 의 JSON)에서 코디네이터가 볼 줄을 만든다. 표 적용이 아닌 명령의 결과에는 빈 목록이다.
// 표에서 빠졌지만 열린 PR 이 걸려 남긴 줄과 배정이 풀린 worker 는 루프의 차례 알림 단계가 보드에서 다시 읽어 코디네이터 세션으로 보낸다
export function rowChangeLines(id: string, stdout: string): string[] {
  type Brief = { number: number | null; name: string; prs: number[] }
  let change: { created?: Brief[]; kept?: Brief[]; removed?: Brief[]; unassigned?: string[] } | undefined
  try {
    change = JSON.parse(stdout.trim().split("\n").at(-1) || "{}")["pr-rows"]
  } catch {
    return []
  }
  if (!change || typeof change !== "object") return []
  const label = (row: Brief) => `${row.number === null ? "" : `PR${row.number} `}${row.name}`
  return [
    ...(change.created?.length ? [`BOARD-PR-ROWS ${id} created ${change.created.map(label).join(", ")}`] : []),
    ...(change.removed?.length ? [`BOARD-PR-ROWS ${id} removed ${change.removed.map((row) => row.name).join(", ")}`] : []),
    ...(change.kept ?? []).map((row) => `BOARD-PR-ROW-KEPT ${id} ${row.name} ${row.prs.map((pr) => `#${pr}`).join(", ")}`),
    ...(change.unassigned ?? []).map((worktree) => `BOARD-PR-ROW-UNASSIGNED ${id} ${worktree}`),
  ]
}

// worker 줄이 그 PR 을 기능 단계나 PR 줄로 맡았는가
export function hasFeaturePr(item: Record<string, unknown>, pr: string): boolean {
  if (!isFeatureItem(item)) return false
  if (boardWorkerRows(item).some((row) => String(row.pr) === pr && row["feature-steps"] && !row["feature-report"])) return true
  return rowsOfPr(item, "", Number(pr)).length > 0
}
