// 값을 정하는 코드는 core 가 소유한다. 기존 import 경로도 유지한다.

import { objectOr } from "../../core/json.ts"
import { isDeepStrictEqual } from "node:util"
import { classify as classifyValues, prDecisionOf as legacyPrDecisionOf, type ClassifyOptions, type PrDecision } from "../../core/completion.ts"

import { allows, readSpecFrontmatter, specDiagnostics } from "./spec-frontmatter.ts"
import { skipsPrReady } from "./spec.ts"

export * from "../../core/completion.ts"

export function classify(messages: Record<string, unknown>[], history: Record<string, unknown>[] = [], options: ClassifyOptions = {}): Record<string, unknown>[] {
  return classifyValues(messages, history, options, isDeepStrictEqual)
}

export function prDecisionOf(text: string): { decision: PrDecision; line: number | null } {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter")
    return {
      decision: spec.meta.kind === "pr" || allows(spec.meta, "pr-create") ? "pr" : "no-pr",
      line: spec.line(["permissions"]),
    }
  if (spec.format === "invalid") return { decision: "unknown", line: spec.errors[0].line }
  return legacyPrDecisionOf(text)
}

export function noPrInstruction(text: string): boolean {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") throw new Error(specDiagnostics(spec).join("\n"))
  return prDecisionOf(text).decision === "no-pr"
}

// 띄우기 기록의 completion 이 none 인가. --no-pr, 준비 보고를 요구하지 않는 지시서, 허락 줄의 「PR 은 열지 않는다」 가 그렇다.
// 띄우기(worker/launch-worker.ts)와 끊긴 띄우기의 복구 기록(loop/steps/launch-queue.ts)이 같은 판정을 쓴다
export function launchSkipsPr(noPr: boolean, specText: string): boolean {
  return noPr || skipsPrReady(specText) || noPrInstruction(specText)
}

// Orca 의 후속 배정과 Task 목록을 함께 보아 같은 Run에서 실제로 이어진 작업의 지시만 읽는다.
export function followUpTaskSpec(tasks: unknown, run: string, dispatch: string, task: string, before: string, shown: unknown): string | null {
  const current = objectOr(shown)
  if (!run || !dispatch || !task || !before || dispatch === before || current.id !== dispatch || current.taskId !== task || current.runId !== run || current.followUpOf !== before) return null
  if (!Array.isArray(tasks)) return null
  const row = tasks.find((item) => item?.id === task)
  const taskRun = row?.run_id ?? row?.runId
  const taskDispatch = row?.dispatch_id ?? row?.dispatchId
  if ((taskRun != null && taskRun !== run) || (taskDispatch != null && taskDispatch !== dispatch)) return null
  return typeof row?.spec === "string" ? row.spec : null
}
