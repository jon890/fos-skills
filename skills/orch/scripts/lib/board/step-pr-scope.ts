import { isAbsolute } from "node:path"
import { hideEventTag, parseEventTag, stageTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import { boardWorkerRows } from "../../core/board-workers.ts"
import type { BoardStep } from "../../core/board.ts"
import { prReferences, prRepositoryKey, scopedPrKey, type PrRepository, type ScopedPr } from "../../core/board-pr-reference.ts"
import { withoutEvidence } from "../../core/evidence.ts"
import { listRequests } from "../coordinator/requests.ts"
import { repositoryOfRemote } from "../distribution/multi-mac-policy.ts"
import { git, mainCheckout } from "../git.ts"
import { failureText, github } from "../github/port.ts"
import { withGhHostRead } from "../github/gh-tick.ts"
import { boardOwner } from "./board-file.ts"
import { stepMergeTask, stepMergeWait } from "./board-ops.ts"
import { boardOwnership } from "./board.ts"
import { dispatchCheckouts } from "./dispatch-owner.ts"
import { eventNumbers } from "./milestones.ts"

export type BarePrScope = "local" | PrRepository | null
export type ScopedStep = { step: BoardStep; targets: ScopedPr[]; action: { kind: "done" | "release"; key: string } | null }
const referencesOfStep = (step: BoardStep) => prReferences(withoutEvidence(hideEventTag(step.text)))

export function hasScopedStepPr(step: BoardStep): boolean {
  return referencesOfStep(step).some((ref) => ref.repo || step.localPrs === false)
}

export function hasBareStepPr(item: Record<string, unknown>, steps: BoardStep[]): boolean {
  const events = eventNumbers(item)
  return steps.some((step) => !step.done && !events.has(step.number) && stageTag(step.text) === null && referencesOfStep(step).some((ref) => !ref.repo))
}

// 각 worker 의 띄우기 기록과 기능·요청의 작업 폴더를 확인한다. 증거가 충돌하거나 남은 폴더를 읽지 못하면 번호를 추정하지 않는다.
export function stepPrScope(repo: string, file: string) {
  const here = mainCheckout(repo)
  const owner = boardOwner(file)
  const checkoutsOf = dispatchCheckouts(repo)
  let own: ReturnType<typeof boardOwnership> | undefined
  let requests: ReturnType<typeof listRequests> | undefined
  const origins = new Map<string, PrRepository | null>()
  const originOf = (checkout: string) => {
    if (!origins.has(checkout)) {
      const result = git(checkout, ["remote", "get-url", "origin"])
      origins.set(checkout, result.code === 0 ? repositoryOfRemote(result.stdout) : null)
    }
    return origins.get(checkout)!
  }
  const bare = (item: Record<string, unknown>, steps: BoardStep[]): BarePrScope => {
    if (!hasBareStepPr(item, steps)) return "local"
    const folders = new Set<string>()
    if (typeof item["feature-repo"] === "string" && item["feature-repo"]) folders.add(item["feature-repo"])
    if (item["request-to"] || item["request-from"]) {
      requests ??= listRequests(repo)
      const target = requests.filter(({ board }) => board.to === item.id || board.from === item.id)
      if (target.length === 0 && item["request-to"]) return null
      for (const request of target) folders.add(request.repo)
    }
    const rows = boardWorkerRows(item)
    const implementers = rows.filter((row) => row.role === "impl" || row.role === "follow")
    for (const { dispatch } of implementers.length ? implementers : rows) {
      if (!dispatch) continue
      own ??= boardOwnership(repo, [])
      if (own.dispatches.has(dispatch)) folders.add(here)
      else {
        // origin 이나 연결 기록이 없는 옛 단일 저장소 보드는 로컬 번호를 계속 쓴다.
        if ((!owner || owner === here) && !folders.size && !own.dispatches.size && !originOf(here)) continue
        const linked = checkoutsOf(dispatch)
        if (!linked?.matches.length) {
          if ((linked && !linked.hasOther && (!owner || owner === here) && !own.dispatches.size) || (!linked && folders.size === 1 && folders.has(here))) continue
          return null
        }
        for (const folder of linked.matches) folders.add(folder)
      }
    }
    if (folders.size === 0) folders.add(owner ?? here)
    if ([...folders].every((folder) => folder === here)) return "local"
    const remotes = new Map<string, PrRepository>()
    for (const folder of folders) {
      if (!isAbsolute(folder)) return null
      const origin = originOf(folder)
      if (!origin) return null
      remotes.set(prRepositoryKey(origin), origin)
    }
    if (remotes.size !== 1) return null
    const local = originOf(here)
    const [target] = remotes.values()
    return local && prRepositoryKey(local) === prRepositoryKey(target) ? "local" : target
  }
  const currentKey = () => {
    const current = originOf(here)
    return current ? prRepositoryKey(current) : null
  }
  return { bare, owner: owner === null || owner === here, defaultHost: () => originOf(owner ?? here)?.host, currentHost: () => originOf(here)?.host, currentKey }
}

export function withLocalPrScope(steps: BoardStep[], bare: BarePrScope): BoardStep[] {
  return bare === "local" ? steps : steps.map((step) => ({ ...step, localPrs: false }))
}

export function scopedSteps(
  item: Record<string, unknown>,
  steps: BoardStep[],
  bare: BarePrScope,
  host: () => string | undefined,
  excluded: (target: ScopedPr) => boolean,
): { rows: ScopedStep[]; unknown: BoardStep[] } {
  const rows: ScopedStep[] = []
  const unknown: BoardStep[] = []
  const events = eventNumbers(item)
  for (const step of steps) {
    if (step.done || events.has(step.number) || stageTag(step.text) !== null) continue
    const tag = parseEventTag(step.text)
    const mark = parseStepMark(step.text)
    const actionable = tag ? null : (stepMergeWait(step) ?? stepMergeTask(step))
    const targets = new Map<string, ScopedPr>()
    let action: ScopedStep["action"] = null
    for (const ref of referencesOfStep(step)) {
      const refHost = ref.repo ? (ref.host ?? host()) : undefined
      const remote = ref.repo ? (refHost ? { host: refHost, repo: ref.repo } : null) : bare
      if (remote === "local") continue
      if (!remote) {
        if (!unknown.includes(step)) unknown.push(step)
        continue
      }
      const target = { ...remote, number: ref.number }
      if (excluded(target)) continue
      targets.set(scopedPrKey(target), target)
      if (actionable?.number === ref.number && actionable.repo === ref.repo && actionable.host === ref.host)
        action = { key: scopedPrKey(target), kind: mark?.mark === "wait" && mark.body ? "release" : "done" }
    }
    if (targets.size) rows.push({ step, targets: [...targets.values()], action })
  }
  return { rows, unknown }
}

export type ScopedPrRead = { state: "OPEN" | "CLOSED" | "MERGED" } | { error: string }

export function readScopedPr(repo: string, pr: ScopedPr, currentHost: string | undefined): ScopedPrRead {
  const hostLoginOnly = currentHost !== pr.host
  const read = () => github().pulls.viewJson(pr.number, "state", { cwd: repo, repo: prRepositoryKey(pr), host: pr.host, lookup: "pr-state-fresh", cache: false, hostLoginOnly })
  const found = hostLoginOnly ? withGhHostRead(pr.host, read) : read()
  if (!found.ok) return { error: failureText(found.failure).replace(/\s+/g, " ") }
  const state = found.value.state
  return state === "OPEN" || state === "MERGED" || state === "CLOSED" ? { state } : { error: "PR 상태를 읽지 못했다" }
}
