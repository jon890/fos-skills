// PR 변경 파일과 base 변경의 겹침 확인.

import { isDoc, judge, parseSharedGroup, verdictText } from "../../core/overlap.ts"
import { unquoteGit } from "../../cleanup/steps/shared.ts"
import { baseRefspec, retryRefLock } from "../../lib/pr/merge-readiness.ts"
import type { RunResult } from "../../lib/proc.ts"
import { overlapVerdict } from "../overlap_units.ts"
import type { BlockedUntil, StepContext } from "./model.ts"
import type { StepState } from "./model.ts"
import { NotReady } from "./model.ts"
import { git, log } from "./runtime.ts"

// 상주 루프나 다른 큐가 같은 ref 를 함께 받다가 난 잠금 충돌이면 다시 받는다
export function fetchOrigin(...args: string[]): RunResult {
  return retryRefLock(() => git("fetch", "-q", ...args))
}

// PR 브랜치는 refs/heads/ 로 받는다. 이름만 적으면 git 이 같은 이름의 태그를 먼저 받는다
export function fetchPrRefs(stepContext: StepContext, state: StepState): boolean {
  const p = state.p
  if (fetchOrigin("origin", baseRefspec(p.base)).code !== 0) return false
  if (git("cat-file", "-e", `${p.ph}^{commit}`).code !== 0) {
    fetchOrigin("origin", p.cross ? `refs/pull/${p.n}/head` : `refs/heads/${p.branch}`)
  }
  return git("cat-file", "-e", `${p.ph}^{commit}`).code === 0
}

export function names(stepContext: StepContext, state: StepState, ...args: string[]): string[] | null {
  // 겹침·문서 전용·합친 사본 검사는 이동 전 경로도 변경 목록에 포함해야 한다
  const done = git("diff", "--name-only", "--no-renames", ...args)
  if (done.code !== 0) return null
  // 한글 경로는 따옴표로 감싸 나와(core.quotePath) 그대로 대조하면 단위와 문서 glob 에 맞지 않는다
  return done.stdout
    .split("\n")
    .filter((x) => x)
    .map(unquoteGit)
}

// PR 이 바꾼 파일 가운데 PR 이 갈라진 뒤 base 에서도 바뀐 파일. 판정하지 못하면 null
export function overlapFiles(stepContext: StepContext, state: StepState): string[] | null {
  const p = state.p
  if (!fetchPrRefs(stepContext, state)) return null
  const mb = git("merge-base", `origin/${p.base}`, p.ph)
  if (mb.code !== 0) return null
  const mine = names(stepContext, state, mb.stdout.trim(), p.ph)
  const theirs = names(stepContext, state, mb.stdout.trim(), `origin/${p.base}`)
  if (mine === null || theirs === null) return null
  const other = new Set(theirs)
  return [...new Set(mine)].filter((file) => other.has(file)).sort()
}

// PR 이 base 에서 갈라진 뒤 바꾼 파일. 판정하지 못하면 null
export function prFiles(stepContext: StepContext, state: StepState): string[] | null {
  const p = state.p
  if (!fetchPrRefs(stepContext, state)) return null
  const mb = git("merge-base", `origin/${p.base}`, p.ph)
  return mb.code !== 0 ? null : names(stepContext, state, mb.stdout.trim(), p.ph)
}

// 앞지르기 하려는 PR 이 미룬 차례 PR 이나 한도 앞지르기에서 지나온 앞 PR(passedOver)과 겹치는지. 판정은 --up-to-date-when overlap 과 같다(core/overlap.ts 의 judge). 읽지 못하면 겹친 것으로 본다
export function overlapsDeferred(stepContext: StepContext, state: StepState): string | null {
  if (!state.against) return null
  const mine = prFiles(stepContext, state)
  const o = state.o
  for (const ahead of [state.against, ...state.passedOver]) {
    if (mine === null || ahead.files === null) return `#${ahead.n} 과 겹치는지 판정하지 못했다`
    const verdict = judge(mine, ahead.files, {
      sharedPaths: o.sharedPaths,
      sharedGroups: o.sharedGroups.map(parseSharedGroup),
      unitPrefix: o.unitPrefix,
      docsGlobs: o.docsGlob.split(",").filter((g) => g),
      groups: o.unitGroups.map((group) => group.split(",")),
    })
    if (verdict.update) return `#${ahead.n} 과 겹친다(${verdict.reason})`
  }
  return null
}

// 앞지르기가 base 최신화나 앞 PR 과의 겹침에 걸렸다. HEAD, base, 앞 PR 목록이 그대로인 동안 다시 읽지 않게 적는다(steps/checks.ts 의 notWorthTrying).
// base 는 방금 판정에 쓴 origin/<base> 다. 넘겨받은 PR 은 큐에 자리가 없어 적지 않는다
export function blockUntilMoved(state: StepState, by: BlockedUntil["by"], why: string): never {
  const p = state.p
  if (state.expectHead === null) {
    state.blocked.set(p.n, { head: p.ph, why, checks: false, until: { by, sha: judgedBaseOf(p.base), ahead: aheadOf(state, p.n), pr: p } })
  }
  throw new NotReady(why)
}

function judgedBaseOf(base: string): string {
  return git("rev-parse", "-q", "--verify", `origin/${base}`).stdout.trim()
}

// base 나 앞 PR 목록이 바뀌었다. HEAD 는 그대로이므로 PR 을 다시 읽지 않고 git 으로 같은 판정만 다시 한다. 아직 걸리면 그 이유, 풀렸으면 null 이다.
// null 이면 부르는 쪽이 PR 을 새로 읽어 처음부터 판정한다. front 는 차례 PR 이다
export function blockedStill(stepContext: StepContext, state: StepState, n: string, front: { n: string; files: string[] }): string | null {
  const blocked = state.blocked.get(n)
  const until = blocked?.until
  if (!blocked || !until || until.by === "docs") return null
  const { pr, against } = state
  state.pr = until.pr
  state.against = front
  try {
    const why = until.by === "clash" ? overlapsDeferred(stepContext, state) : needsUpdate(stepContext, state) ? blocked.why : null
    if (why !== null) state.blocked.set(n, { ...blocked, why, until: { ...until, sha: judgedBaseOf(until.pr.base), ahead: aheadOf(state, n) } })
    return why
  } finally {
    state.pr = pr
    state.against = against
  }
}

// 이 PR 앞에 남은 큐의 PR 번호
export function aheadOf(state: StepState, n: string): string {
  return state.remaining.slice(0, Math.max(0, state.remaining.indexOf(Number(n)))).join(",")
}

// PR 이 바꾼 파일이 모두 --docs-glob 에 맞으면 true. 바꾼 파일이 없거나 판정하지 못하면 false
export function docsOnly(stepContext: StepContext, state: StepState): boolean {
  const p = state.p
  const mb = git("merge-base", `origin/${p.base}`, p.ph)
  if (mb.code !== 0) return false
  const files = names(stepContext, state, mb.stdout.trim(), p.ph)
  const patterns = state.o.docsGlob.split(",").filter((g) => g)
  return files !== null && files.length > 0 && files.every((file) => isDoc(file, patterns))
}

// --up-to-date-when overlap: 최신화가 필요하면(판정하지 못한 경우 포함) true. 판정 한 줄은 여기서 찍는다
export function needsUpdate(stepContext: StepContext, state: StepState): boolean {
  const p = state.p
  const o = state.o
  if (!fetchPrRefs(stepContext, state)) {
    log(`${p.n} 판정: 갱신 필요(판정 실패: PR HEAD 나 base 를 받지 못했다)`)
    return true
  }
  const judgedBase = git("rev-parse", "-q", "--verify", `origin/${p.base}`).stdout.trim()
  const done = overlapVerdict({
    base: `origin/${p.base}`,
    head: p.ph,
    sharedPaths: o.sharedPaths,
    sharedGroups: o.sharedGroups,
    unitPrefix: o.unitPrefix,
    docsGlob: o.docsGlob,
    unitGroups: o.unitGroups,
  })
  if ("error" in done) {
    log(`${p.n} 판정: 갱신 필요(판정 실패: 오류: ${done.error.replaceAll("\n", " ")})`)
    return true
  }
  log(`${p.n} 판정: ${verdictText(done.verdict)}`)
  if (done.verdict.update) return true
  // 판정한 base 를 적어 둔다. 머지 직전에 base 가 움직였는지 다시 본다
  p.judgedBase = judgedBase
  return false
}
