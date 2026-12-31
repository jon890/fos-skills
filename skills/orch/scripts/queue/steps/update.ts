// 차례가 온 PR 의 base 최신화.
// update-branch 앞에서 계약 머리 자동 합치기(lib/pr/contract-merge.ts)를 본다. config.json 의 contracts 절이 있고 같은 저장소 PR 이며
// origin/<base> 와 합친 충돌 파일이 모두 contracts.paths 에 맞으면 로컬에서 합쳐 push 하고 update-branch 를 부르지 않는다.
// 합치지 못하면 `CONTRACT-MERGE-FAIL` 을 로그에 쓰고 지금처럼 update-branch 를 부른다(충돌이면 Conflict 로 worker 에게 간다).
// update-branch 와 계약 합치기의 push 바로 앞에서 로컬 변경을 다시 본다(gate.ts 의 refuseLocalWork). 있으면 합치지 않고 그 PR 을 보류한다.
// 앞 독립 검증을 이어 쓸 때 겹친 변경이 아직 HEAD 에 없으면 합친다. without_base_merge 를 켜면 큐가 별도로 요구하는 최신화만 따른다.
// before-merge 핸들러의 합치기 요청(종료 코드 11)도 같은 합치기(mergeBaseOnce)를 쓴다. 횟수 한도와 보류는 mergeForHook 이 정한다.

import { preflight, queueWrite, localPreflight } from "../../lib/pr/guarded-write.ts"
import { isPublicBranch } from "../../core/knowledge-public.ts"
import { carriedCommit } from "../../core/merge-readiness.ts"
import type { CarriedCommit } from "../../core/merge-readiness.ts"
import { verificationCarryOverOf } from "../../core/queue-settings.ts"
import { loadConfig } from "../../lib/config.ts"
import { requestBaseMerge } from "../../lib/records/knowledge-public-store.ts"
import { contractSettings, mergeContracts, onlyContracts } from "../../lib/pr/contract-merge.ts"
import { withGhPolling } from "../../lib/github/gh-caller.ts"
import { updateBranch } from "../../lib/github/gh.ts"
import { github } from "../../lib/github/port.ts"
import { recordHookUpdateLimit } from "../../lib/queue/hook-update-limit.ts"
import { conflicts, git as gitIn } from "../../lib/git.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { riskyUpdate } from "../../lib/queue/risky-update.ts"
import { waitChecks } from "./checks.ts"
import type { Judged } from "./checks.ts"
import { askReadiness, readinessTarget, readOptions, refuseLocalWork } from "./gate.ts"
import type { StepContext } from "./model.ts"
import { Conflict, Deferred, HOOK_UPDATE_LIMIT, NotReady, REJUDGE_LIMIT } from "./model.ts"
import type { StepState } from "./model.ts"
import { blockUntilMoved, docsOnly, fetchPrRefs, needsUpdate, overlapFiles, prFiles } from "./overlap.ts"
import { field, turn } from "./pr.ts"
import { checkQueueMerge } from "./read-head.ts"
import { chomp, git, isDigits, log, nap, out, refuseWhenStopping, stop } from "./runtime.ts"

// base 가 HEAD 보다 앞선 커밋 수(compare 의 behind_by). 조회하지 못하면 빈 글이라 호출부가 비교 실패로 멈춘다
function behindBy(state: StepState): string {
  const p = state.p
  const compared = github().repos.behindBy({ host: p.apiHost, slug: `${p.owner}/${p.repo}` }, p.base, p.ph)
  return compared.ok ? chomp(compared.value) : ""
}

// 원격 base 의 지금 SHA. 조회하지 못하면 base 가 움직인 것으로 읽지 않고 멈춘다
export function remoteBase(stepContext: StepContext, state: StepState): string {
  const p = state.p
  const done = git("ls-remote", "origin", `refs/heads/${p.base}`)
  const sha = done.code === 0 ? done.stdout.split("\t")[0].trim() : ""
  if (!sha) stop(`${p.n} base 조회 실패`)
  return sha
}

// 머리 주석의 계약 머리 자동 합치기. push 했으면 true 다. 설정이 없거나 합칠 대상이 아니거나 실패하면 false 다
export async function contractMerged(stepContext: StepContext, state: StepState): Promise<boolean> {
  const p = state.p
  if (p.cross) return false
  const settings = contractSettings(loadConfig(state.repoDir))
  if (!settings) return false
  if (!fetchPrRefs(stepContext, state)) {
    log(`${p.n} CONTRACT-MERGE-FAIL PR HEAD 나 base 를 받지 못했다`)
    return false
  }
  const baseSha = gitIn(state.repoDir, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${p.base}`]).stdout.trim()
  const judged = baseSha ? conflicts(state.repoDir, baseSha, p.ph) : null
  if (!judged || !judged.ok) {
    log(`${p.n} CONTRACT-MERGE-FAIL base 와 합쳐 보지 못했다`)
    return false
  }
  if (!judged.conflict || !onlyContracts(judged.files, settings)) return false
  // 합치기 명령은 몇 분 걸릴 수 있어 부르기 전에도 본다
  await refuseLocalWork(stepContext, state)
  const target = { ref: queueWrite(state.repoDir, p).repo, number: Number(p.n), branch: p.branch, head: p.ph, base: p.base, baseSha }
  const merged = await mergeContracts(state.repoDir, target, settings, () => refuseLocalWork(stepContext, state))
  if (merged.kind === "pushed") {
    p.pushedHead = merged.head
    log(`${p.n} CONTRACT-MERGED ${merged.head.slice(0, 8)} 계약 머리만 충돌해 로컬에서 합쳐 push 했다: ${judged.files.join(", ")}`)
    if (merged.output) log(merged.output)
    return true
  }
  log(`${p.n} CONTRACT-MERGE-FAIL ${merged.kind === "failed" ? merged.reason : merged.kind === "other" ? `다른 파일도 충돌한다: ${merged.files.join(", ")}` : "git 이 충돌 없이 합쳤다"}`)
  return false
}

// 기준 브랜치와 겹쳐도 앞 독립 검증을 이어 쓰는 통과. 설정을 끈 저장소에서는 묻지 않는다. 다른 이유로 막히면 null 이고 머지 전 검사가 그 이유를 낸다.
// 이어 쓰는 PR 인지는 state.carrying 에 적는다. 합친 HEAD 에 체크가 없어 막힌 PR 도 든다
async function carriedPass(stepContext: StepContext, state: StepState, checks: Judged): Promise<CarriedCommit | null> {
  state.carryOver ??= verificationCarryOverOf(loadConfig(state.repoDir)) !== null
  if (!state.carryOver) return null
  const readiness = await askReadiness(stepContext, state, { only: ["verification"], mergesBase: true }, checks ? { rollup: checks.rollup } : undefined)
  const carried = carriedCommit(readiness.snapshot.facts)
  if (carried) state.carrying.add(state.p.n)
  else state.carrying.delete(state.p.n)
  return readiness.reasons.length > 0 ? null : carried
}

// --up-to-date-when risky: 뒤처진 PR 을 최신화해야 하는 이유. 위험한 PR 이 아니거나 봇만 바꾼 겹침으로 앞 검증을 이어 쓰면 null 이다
export async function riskyReason(stepContext: StepContext, state: StepState, seen?: Parameters<typeof readOptions>[2]): Promise<string | null> {
  if (!fetchPrRefs(stepContext, state)) return "PR HEAD 나 base 를 받지 못했다"
  return riskyUpdate(readinessTarget(state), `refs/remotes/origin/${state.p.base}`, readOptions(stepContext, state, seen))
}

// 필수 체크를 기다리고, 켜져 있으면 base 최신화와 문서 PR 갱신을 한다. 마지막에 읽은 체크를 돌려준다
export async function bringUpToDate(stepContext: StepContext, state: StepState): Promise<Judged> {
  const o = state.o
  const p = state.p
  const n = p.n
  let rounds = 0
  p.judgedBase = null
  for (;;) {
    p.judgedBase = null
    p.riskSkipped = false
    turn(stepContext, state, rounds > 0 ? TURN_PHASES.updated : TURN_PHASES.checks)
    // 차례를 처음 볼 때 체크가 하나도 없으면 기다리지 않고 멈춘다. 마지막 재판정은 HEAD 가 바뀐 PR 도 다시 보므로 새 CI 가 붙기를 기다린다.
    // before-merge 의 요청으로 방금 합친 HEAD 도 새 CI 가 아직 붙지 않았을 수 있어 기다린다
    // 차례가 온 PR 의 첫 확인은 큐의 조회고, 쉬었다 다시 보는 확인은 자동 조회다. 자동 조회가 다른 서비스의 몫을 남기려고 쉬면 한도 대기(limit.ts)로 초기화 시각까지 기다린다
    const noChecksStop = rounds === 0 && !state.rechecking && p.hookMergedHead !== p.ph && p.followedHead !== p.ph && !state.carryHeads.has(p.ph)
    const checks = await withGhPolling("queue wait", () => waitChecks(stepContext, state, { noChecksStop, firstWait: rounds === 0 }))
    let updateDocs = false
    if (o.updateDocs) {
      const ov = overlapFiles(stepContext, state)
      if (ov === null) stop(`${n} 문서 PR 의 겹침 판정 실패`)
      if (ov.length > 0 && docsOnly(stepContext, state)) {
        if (state.mode === "quick") blockUntilMoved(state, "docs", "문서 PR 의 갱신이 필요하다")
        const ms = await field(stepContext, state, n, "mergeStateStatus", ".mergeStateStatus")
        if (ms !== "CLEAN") stop(`${n} 문서 PR 을 갱신하려면 GitHub CLEAN 이 필요하다(현재 ${ms})`)
        updateDocs = true
      }
    }
    const carried = await carriedPass(stepContext, state, checks)
    // 합치는 사이 겹쳐 이제야 이어 쓰는 PR 로 알게 된 HEAD 다. 체크가 없어도 되는 저장소라 대기를 지나쳤으므로 체크가 붙기를 다시 기다린다
    if (checks?.none && state.carrying.has(n) && (p.followedHead === p.ph || p.hookMergedHead === p.ph) && !state.carryHeads.has(p.ph)) {
      state.carryHeads.add(p.ph)
      continue
    }
    const needsBase = carried?.needsBase === true && !carried.withoutBase
    if (!(o.upToDate || updateDocs || needsBase)) return checks
    // 비교보다 먼저 읽는다. 그 사이 base 가 움직였으면 나중에 다른 값으로 보여 다시 판정한다
    const baseAtCompare = remoteBase(stepContext, state)
    const behind = behindBy(state)
    if (!isDigits(behind)) stop(`${n} base 와 비교 실패`)
    if (behind === "0") {
      // 최신이라 판정은 거치지 않는다. 이 뒤(스레드 조회, mergeable 재시도, 머지 전 명령)에 base 가
      // 움직이면 readyToMerge 가 다시 판정하도록 지금 base 를 적어 둔다
      p.judgedBase = baseAtCompare
      return checks
    }
    // 문서 PR 갱신(updateDocs)과 이어 쓰는 검증의 합치기(needsBase)는 겹침을 이미 확인한 뒤의 결정이라 판정을 거치지 않는다
    if (o.upToDateWhen !== "always" && !updateDocs && !needsBase) {
      // 갱신하고 CI 를 기다리는 사이 base 가 또 움직였을 수 있어, 이 자리에 올 때마다 새로 판정한다
      p.judgments += 1
      if (p.judgments > REJUDGE_LIMIT + 1) stop(`${n} 다시 판정을 ${REJUDGE_LIMIT}번 했는데도 base(${p.base}) 가 계속 움직인다`)
      if (o.upToDateWhen === "risky") {
        // 묶음 PR 에는 구성 PR 의 라벨이 없어 위험한지 가려내지 못한다
        const risk = o.batch ? "묶음 PR 이다" : await riskyReason(stepContext, state, checks ? { rollup: checks.rollup } : undefined)
        log(`${n} 판정: ${risk === null ? "바로 머지" : `갱신 필요(${risk})`}`)
        if (risk === null) {
          // 비교하기 전에 읽은 base 다. 그 뒤 움직였으면 머지 직전에 다시 판정한다
          p.judgedBase = baseAtCompare
          p.riskSkipped = true
          return checks
        }
      } else if (!needsUpdate(stepContext, state)) return checks
    }
    if (state.mode === "quick") blockUntilMoved(state, "update", needsBase ? "앞 독립 검증을 이어 쓰려면 base 최신화가 필요하다" : "base 최신화가 필요하다")
    rounds += 1
    if (rounds > (o.upToDateWhen === "always" ? 3 : REJUDGE_LIMIT + 1)) {
      stop(`${n} base 를 ${rounds - 1}번 merge 해도 최신이 아니다. base 가 계속 움직인다`)
    }
    log(`${n} base(${p.base}) 보다 ${behind} 커밋 뒤처졌다. update-branch 후 체크를 다시 기다린다${needsBase ? ". 합친 커밋의 CI 가 통과하면 앞 독립 검증을 이어 쓴다" : ""}`)
    await mergeBaseOnce(stepContext, state)
    // 체크를 기다리는 동안 뒤 PR 을 먼저 머지할 수 있게 대기를 미룬다(머리 주석의 「앞지르기」). 바꾼 파일을 읽지 못하면 미루지 않는다
    if (state.mode === "defer") {
      const files = prFiles(stepContext, state)
      if (files !== null) throw new Deferred(n, files)
    }
  }
}

// 차례가 온 이 PR 에 base 를 한 번 합치고 새 HEAD 를 p.ph 에 둔다. 검사한 HEAD 를 넘겨, 그 뒤에 push 된 커밋이 있으면 GitHub 가 거부하게 한다.
// 계약 머리 자동 합치기를 먼저 보고, 아니면 update-branch 를 부른다. accepted 는 합치기가 받아들여진 바로 뒤에 부른다. 충돌은 Conflict 다. merge-turn 은 draft 여부를 보지 않는다
export async function mergeBaseOnce(stepContext: StepContext, state: StepState, accepted?: () => void): Promise<void> {
  const p = state.p
  const n = p.n
  refuseWhenStopping(n)
  preflight({ ...queueWrite(state.repoDir, p), kind: "update" })
  // 공개 지식 PR 은 GitHub 의 update-branch 로 합치지 않는다. 게시 모듈이 합친 결과를 검사하고, 내용이 바뀌면 새 승인을 받아 같은 PR 에 올린다
  if (isPublicBranch(p.branch)) {
    const asked = requestBaseMerge(state.repoDir, p.branch)
    stop(asked === "unknown" ? `${n} 공개 지식 브랜치의 게시 기록이 없어 기준 브랜치를 합치지 않는다` : `${n} 공개 지식 PR 은 게시 모듈이 기준 브랜치를 합친 뒤 다시 머지한다`)
  }
  const pushed = await contractMerged(stepContext, state)
  if (!pushed) {
    await refuseLocalWork(stepContext, state)
    localPreflight({ ...queueWrite(state.repoDir, p), kind: "update" })
    const updated = updateBranch(`${p.owner}/${p.repo}`, { number: Number(n), isDraft: false }, "merge-turn", {
      host: p.apiHost,
      expectedHead: p.ph,
    })
    if (updated.code !== 0) {
      if (/conflict/i.test(updated.stderr + updated.stdout)) throw new Conflict(`${n} update-branch 가 충돌로 실패했다`)
      stop(`${n} update-branch 실패`)
    }
  }
  accepted?.()
  // update-branch 는 비동기라 PR HEAD 가 바뀔 때까지 기다린다. 계약 합치기의 push 도 GitHub 에 보이기까지 같은 방법으로 기다린다
  let next = ""
  for (let i = 0; i < 12; i++) {
    await nap(stepContext, 5)
    next = await field(stepContext, state, n, "headRefOid", ".headRefOid")
    if (next && next !== p.ph) break
  }
  if (!next || next === p.ph) stop(`${n} update-branch 뒤 HEAD 가 바뀌지 않았다`)
  checkQueueMerge(state, pushed && p.pushedHead ? p.pushedHead : p.ph, next)
  p.ph = next
  // 한도를 기다린 뒤 처음부터 다시 판정해도 이 HEAD 의 CI 가 붙기를 기다린다
  p.followedHead = next
  state.followHead(n, next)
}

// before-merge 핸들러의 base 합치기 요청(종료 코드 11)을 따른다. reason 은 핸들러의 이유다.
// 큐 설정(--require-up-to-date, --up-to-date-when, --stop-on-hold)과 관계없이 같게 동작하고, 합친 뒤 대기를 미루지 않는다.
//   앞지르기 시도(quick)   아직 준비되지 않은 것으로 보고 제 차례에 다시 본다(NotReady)
//   큐 실행 하나에서 그 PR 의 요청을 HOOK_UPDATE_LIMIT 번 따랐다
//                          한도 보류 기록(lib/queue/hook-update-limit.ts)에 지금 HEAD 를 쓰고 `HOOK-UPDATE-LIMIT <PR> <HEAD>` 를 낸 뒤 보류한다
//   base 보다 뒤처지지 않았다  합칠 커밋이 없어 HEAD 가 바뀌지 않으므로 보류한다
// 그 밖에는 base 를 한 번 합친다. 부르는 쪽(merge.ts 의 readyToMerge)이 체크 대기부터 다시 돌아 새 HEAD 에서 before-merge 를 다시 낸다
export async function mergeForHook(stepContext: StepContext, state: StepState, reason: string): Promise<void> {
  const p = state.p
  const n = p.n
  if (state.mode === "quick") throw new NotReady("훅이 base 합치기를 요청했다")
  const count = state.hookUpdates.get(n) ?? 0
  if (count >= HOOK_UPDATE_LIMIT) {
    try {
      recordHookUpdateLimit(state.repoDir, Number(n), { head: p.ph, at: new Date().toISOString(), reason })
    } catch (e) {
      // 쓰지 못해도 보류는 그대로 한다. 루프는 지금 규칙(HEAD 가 바뀌면 다시 건다)으로 돌아간다
      out(`경고: ${n} 합치기 요청 한도 기록을 쓰지 못했다: ${(e as Error)?.message ?? String(e)}`)
    }
    out(`HOOK-UPDATE-LIMIT ${n} ${p.ph}`)
    stop(`${n} HOOK-UPDATE 한도(${HOOK_UPDATE_LIMIT}번)를 넘었다: ${reason}`)
  }
  const behind = behindBy(state)
  if (!isDigits(behind)) stop(`${n} base 와 비교 실패`)
  if (behind === "0") stop(`${n} 합치기 요청을 받았지만 base(${p.base}) 보다 뒤처지지 않았다: ${reason}`)
  log(`${n} before-merge 가 base 합치기를 요청했다(${count + 1}/${HOOK_UPDATE_LIMIT}). base(${p.base}) 보다 ${behind} 커밋 뒤처졌다. update-branch 후 체크를 다시 기다린다`)
  // GitHub API 한도로 거절된 합치기는 세지 않는다. 기다린 뒤 다시 판정하면 핸들러가 또 요청한다
  await mergeBaseOnce(stepContext, state, () => state.hookUpdates.set(n, count + 1))
  p.hookMergedHead = p.ph
}
