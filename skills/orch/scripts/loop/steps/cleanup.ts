// 정리(틱 4): Run 마다 cleanup-sweep --repo <repo> --kill-holders [--remote-branches] --apply [--run <run>] [--specs-dir <그 Run 의 dir>].
//     --remote-branches 와 --orphans 는 저장소 공유 일이라 주 Run 의 차례에서만 준다.
//     --orphans 뒤에는 기록을 읽어 주인 없이 남은 것을 ORPHAN-KEPT 로 알린다(lib/cleanup/orphan-notice.ts).
//     루프가 꺼진 동안 다른 저장소의 루프가 지우고 알리지 못한 것은 ORPHAN-REMOVED 로 알린다(lib/cleanup/orphan-removed.ts).
//     남긴 임시 워크트리는 TEMP-WORKTREE-KEPT 로 저장소마다 하루 한 번 알린다(같은 파일).
//     정리 출력의 `FINISH-MISSING #<PR> <글>` 줄(cleanup/steps/worktrees.ts 의 「마무리 빠짐」)은 그 Run 에 Orca 메시지로 FINISH-MISSING(pr 그 PR,
//     text `<글>. 마무리를 뒤늦게 돌리려면 orch queue finish <PR> --repo <repo> [--run <Run>]`)으로 옮긴다.
//     다른 Run 의 워크트리면 담당 Run 을 모른다고 알리고 명령에서 --run 을 뺀다. 같은 PR 은
//     한 번만 쓴다(finish-missing.schema.ts). 워크트리를 치우지 못해 다음 틱이 같은 줄을 내도 다시 깨우지 않는다
//     `APPROVAL-EXPIRED <카드 id> <Run> <제목>` 줄(lib/cleanup/folder-retention.ts 의 expireApprovals)은 그 카드의 Run 에 APPROVAL-EXPIRED 알림으로 옮긴다.
//     모아 보내는 종류다(lib/coordinator/notice-digest.ts). 같은 카드는 한 번만 보내고(approval-expired.schema.ts),
//     보낸 지 EXPIRED_KEEP_DAYS(승인 파일의 기록 보관 기간과 같은 7일)가 지난 항목은 같은 단계에서 지운다.
//     공개 지식 카드는 직접 다시 올리지 말라고 적고, 루프가 다시 묻지 않는 경우의 할 일은 loop.log 의 줄에서 보게 한다(expiredNext).
//     루프는 승인 모듈을 가져오지 않는다(tests/structure/board-approval-docs.spec.ts)
//
// 잠자기: macOS의 시간 초과는 절전을 뺀 실행 시간과 단조 시계를 비교한다. 그 밖에는 벽시계와 단조 시계의 차이를 본다(sweepVerdict).
//     잠자는 동안 네트워크와 ssh 가 끊겨 시간 초과(124)나 publickey 거절로 끝나지만 다음 회차에는 대개 성공한다.
//     그래서 WATCH-ERROR 대신 loop.log 에 `WATCH-SLEPT cleanup: <이유>` 만 남기고 errors 의 `cleanup-slept@<Run>` 에 이유를 적는다.
//     다음 회차가 성공하면 둘 다 지워 알리지 않는다. 다음 회차도 실패하면 잠자기 여부와 상관없이 WATCH-ERROR 로 알린다.
//     잠자기가 아닌 시간 초과는 이유에 그때 돌던 정리 단계를 붙인다(`종료 코드 124 (시간 초과, 단계 remote-branches)`).
//     단계는 cleanup-sweep 이 ORCH_SWEEP_CACHE 폴더의 stage 파일에 적는다(cleanup/cleanup-sweep.ts 의 markStage)
//
// 실패의 이유: 정리가 2 로 끝나면 같은 폴더의 이유 목록(lib/cleanup/sweep-failures.ts)을 읽는다(sweepReasons). 모두 GitHub 조회 한도면 알리지 않고,
//     다른 이유가 섞였으면 그것만 알린다(errors.ts 머리 주석의 「조회 한도」). 목록이 없으면 stderr 의 마지막 `cleanup-sweep: ` 줄을 알림에 붙인다

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { pruneFixDrafts } from "../../lib/board/fix-hold.ts"
import { sendOrphanNotice, sendTempNotice } from "../../lib/cleanup/orphan-notice.ts"
import { sendRemovedNotice } from "../../lib/cleanup/orphan-removed.ts"
import { clearSweepFailures, readSweepFailures } from "../../lib/cleanup/sweep-failures.ts"
import { orchWord, scriptPath } from "../../lib/commands.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { run as runCommand, runAsync, scriptCommand } from "../../lib/proc.ts"
import { shQuote } from "../../lib/py.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { parseApprovalExpired } from "./approval-expired.schema.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter, splitLimited } from "./errors.ts"
import { parseFinishMissing } from "./finish-missing.schema.ts"
import { iso, lines, log, oneLine, relay, rowsOf, SWEEP_TIMEOUT_MS } from "./shared.ts"

// 벽시계가 단조 시계보다 이만큼 더 가면 그동안 잠든 것으로 본다. 틱 하나의 지연이나 시계 보정(수 초)보다 넉넉히 크다
export const SLEEP_GAP_MS = 60_000
// 만료 알림 기록을 남기는 기간. 승인 파일이 닫힌 기록을 남기는 기간(core/approvals.ts 의 KEEP_DAYS)과 같다
const EXPIRED_KEEP_DAYS = 7

export type SweepVerdict = { kind: "ok" } | { kind: "slept"; reason: string } | { kind: "error"; reason: string }

// 정리 한 번의 결과를 정한다(머리 주석의 「잠자기」). wallMs 와 monoMs 는 같은 구간의 벽시계와 단조 시계 경과다.
// sleptBefore 는 앞 회차가 잠자기로 넘긴 실패인지다. 그러면 이번 실패는 잠자기여도 알린다
export function sweepVerdict(done: { code: number; timedOut: boolean }, wallMs: number, monoMs: number, stage: string | null, sleptBefore: boolean, activeMs: number | null = null): SweepVerdict {
  if (done.code === 0) return { kind: "ok" }
  // 깨어 있던 시간만으로 제한에 닿았다면 절전이 섞여도 시간 초과를 알린다.
  const gap = activeMs === null ? wallMs - monoMs : monoMs - activeMs
  const slept = gap > SLEEP_GAP_MS && (activeMs === null || activeMs < SWEEP_TIMEOUT_MS)
  const base = `종료 코드 ${done.code}`
  if (slept && !sleptBefore) return { kind: "slept", reason: `${base} (잠자기 ${Math.round(gap / 60_000)}분)` }
  if (done.timedOut && !slept) return { kind: "error", reason: `${base} (시간 초과${stage ? `, 단계 ${stage}` : ""})` }
  return { kind: "error", reason: sleptBefore ? `${base} (잠자기 뒤 다시 실패)` : base }
}

// 실패한 정리의 이유를 조회 한도와 그 밖으로 나눈다(머리 주석의 「실패의 이유」). 이유 목록은 정리가 끝까지 돌고 2 로 끝났을 때만 믿는다
export function sweepReasons(done: { code: number; timedOut: boolean; stderr: string }, failures: string[] | null): { limited: string | null; other: string | null } {
  if (done.code === 0 || done.timedOut) return { limited: null, other: null }
  if (done.code === 2 && failures !== null) return splitLimited(failures)
  const line = lines(done.stderr).findLast((one) => one.startsWith("cleanup-sweep: "))
  return { limited: null, other: line?.slice("cleanup-sweep: ".length) || null }
}

function stageOf(cacheDir: string): string | null {
  try {
    return readFileSync(join(cacheDir, "stage"), "utf8").trim() || null
  } catch {
    return null
  }
}

// cleanup/steps/worktrees.ts 의 「마무리 빠짐」. 정리 출력의 FINISH-MISSING 줄을 그 Run 에 Orca 메시지로 옮긴다. 같은 PR 은 한 번만 쓴다
function relayFinishMissing(repo: string, stdout: string, run: string | null): void {
  const found = lines(stdout)
    .map((line) => /^\s*FINISH-MISSING #(\d+) (.*)$/.exec(line))
    .filter((m) => m !== null)
  if (found.length === 0) return
  const file = stateFile(repo, "finish-missing.json")
  const seen = parseFinishMissing(jsonOf(file))
  let changed = false
  for (const m of found) {
    if (Object.hasOwn(seen, m[1])) continue
    const unknownRun = m[2].includes("이 Run 의 worker 행이 없고 머지 뒤 마무리 표시가 없다")
    const command = `${orchWord()} queue finish ${m[1]} --repo ${shQuote(repo)}`
    const hint = unknownRun ? `담당 Run 을 모른다. 마무리를 뒤늦게 돌리려면 담당 Run 의 세션에서 실행한다: ${command}` : `마무리를 뒤늦게 돌리려면 ${command}${run ? ` --run ${run}` : ""}`
    try {
      sendNotice("FINISH-MISSING", Number(m[1]), `${m[2]}. ${hint}`, run)
      seen[m[1]] = iso()
      changed = true
    } catch (e) {
      log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }
  if (!changed) return
  try {
    saveText(file, `${JSON.stringify(seen)}\n`)
  } catch (e) {
    log(`orch-loop: 마무리 빠짐 기록을 쓰지 못했다: ${oneLine(e)}`)
  }
}

// 공개 지식의 게시 카드 id(lib/records/knowledge-public-review.ts 의 cardId)
const PUBLIC_CARD = /^knowledge-public-[0-9a-f]{8}$/

function expiredNext(id: string): string {
  if (!PUBLIC_CARD.test(id)) return "아직 필요하면 카드를 다시 올린다"
  return "이 카드는 직접 다시 올리지 않는다. 승인했던 카드는 상주 루프가 새 카드로 다시 묻지만, 이미 한 번 새로 올린 원고면 새 카드를 올리지 않는다. orch paths state/loop.log 가 내는 파일에서 그때는 KNOWLEDGE-PUBLIC-CLOSED 줄에 적힌 할 일을 따르고, 고치기를 눌렀던 카드는 KNOWLEDGE-PUBLIC-REVISE 줄의 의견을 따른다"
}

// lib/cleanup/folder-retention.ts 의 expireApprovals 가 낸 APPROVAL-EXPIRED 줄을 카드의 Run 에 알린다. 같은 카드 id 는 한 번만 보낸다
export function relayApprovalExpired(repo: string, stdout: string, nowMs = Date.now()): void {
  const found = lines(stdout)
    .map((line) => /^\s*APPROVAL-EXPIRED (\S+) (\S+) (.*)$/.exec(line))
    .filter((m) => m !== null)
  const file = stateFile(repo, "approval-expired.json")
  const saved = jsonOf(file)
  if (saved === null && found.length === 0) return
  const seen = parseApprovalExpired(saved)
  let changed = false
  for (const [id, at] of Object.entries(seen)) {
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN
    if (Number.isFinite(time) && nowMs - time <= EXPIRED_KEEP_DAYS * 86_400_000) continue
    delete seen[id]
    changed = true
  }
  for (const [, id, run, title] of found) {
    if (Object.hasOwn(seen, id)) continue
    try {
      sendNotice("APPROVAL-EXPIRED", null, `승인 카드 ${id}(${title})는 누른 뒤 확인 단계 없이 기한이 지나 정리가 닫았다. ${expiredNext(id)}`, run, repo)
      seen[id] = new Date(nowMs).toISOString()
      changed = true
    } catch (e) {
      log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }
  if (!changed) return
  try {
    saveText(file, `${JSON.stringify(seen)}\n`)
  } catch (e) {
    log(`orch-loop: 승인 카드 만료 기록을 쓰지 못했다: ${oneLine(e)}`)
  }
}

// macOS에서 libuv가 mach_continuous_time을 쓰면 타이머와 hrtime 모두 잠든 시간까지 센다.
// 절전 중 멈추는 시계를 읽을 수 없으면 기존 벽시계와 단조 시계 비교를 쓴다.
function awakeMs(): number | null {
  if (process.platform !== "darwin") return null
  const result = runCommand(["/usr/bin/perl", "-T", "-MTime::HiRes", "-e", "print Time::HiRes::clock_gettime(Time::HiRes::CLOCK_UPTIME_RAW())"], { timeoutMs: 1000, killSignal: "SIGKILL" })
  const seconds = Number(result.stdout)
  return result.code === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

export async function sweepRuns(ctx: StepContext, state: StepState, awake = awakeMs): Promise<StepResult> {
  const { runs } = ctx
  const { report, errors } = reporter(ctx)
  if (state.prs.ok) {
    try {
      pruneFixDrafts(ctx.repo, [...state.prs.mine, ...(state.prs.others ?? [])])
      if (ctx.previous["fix-drafts"] || ctx.previous[`fix-drafts@${ctx.primary}`]) report("fix-drafts", null)
    } catch (e) {
      report("fix-drafts", oneLine(e))
    }
  }
  const cacheDir = mkdtempSync(join(tmpdir(), "orch-sweep-"))
  try {
    const known = Object.fromEntries([...ctx.lookup.rows].flatMap(([run, result]) => (result.ok ? [[run, result.rows]] : [])))
    writeFileSync(join(cacheDir, "known-workers.json"), JSON.stringify(known))
    // 4. 정리. Run 마다 그 Run 범위로 돈다. 원격 브랜치 정리는 저장소 공유 일이라 주 Run 의 차례에서만 한다
    for (const [i, { run, specsDir }] of runs.entries()) {
      try {
        const sweep = process.env.CLEANUP_SWEEP || scriptPath("cleanup-sweep")
        const args = ["--repo", ctx.repo, "--kill-holders", ...(i === 0 ? ["--remote-branches", "--orphans"] : []), "--apply"]
        if (run) args.push("--run", run)
        if (run) {
          const workers = rowsOf(run, ctx.lookup)
          if (!workers.ok) {
            // 같은 Orca 장애를 질문 단계가 이미 알렸으면 정리 실패로 다시 깨우지 않는다. 느린 틱은 질문 확인을 돌지 않지만 빠른 틱이 알린다
            log(`orch-loop: ${run} 의 worker 목록을 읽지 못해 정리를 건너뛴다: ${workers.error}`)
            report("cleanup", ctx.kind === "slow" || state.waiting.get(run) === null ? null : workers.error, { run })
            continue
          }
        }
        if (specsDir) args.push("--specs-dir", specsDir)
        rmSync(join(cacheDir, "stage"), { force: true })
        clearSweepFailures(cacheDir)
        const awakeStart = awake()
        const wallStart = Date.now()
        const monoStart = process.hrtime.bigint()
        const done = await runAsync(scriptCommand(sweep, args), { cwd: ctx.repo, timeoutMs: SWEEP_TIMEOUT_MS, group: true, env: { ORCH_SWEEP_CACHE: cacheDir } })
        const monoMs = Number((process.hrtime.bigint() - monoStart) / 1_000_000n)
        // 알림을 보내는 동안 잠든 시간은 정리 명령의 실행 시간에 넣지 않는다.
        const wallMs = Date.now() - wallStart
        const awakeEnd = done.timedOut && awakeStart !== null ? awake() : null
        const activeMs = awakeStart !== null && awakeEnd !== null && awakeEnd > awakeStart ? awakeEnd - awakeStart : null
        relay(done)
        relayFinishMissing(ctx.repo, done.stdout, run)
        relayApprovalExpired(ctx.repo, done.stdout)
        if (i === 0) await sendOrphanNotice(ctx.repo, run).catch((e) => log(`orch-loop: 주인 없는 워크트리를 알리지 못했다: ${oneLine(e)}`))
        if (i === 0) await sendTempNotice(ctx.repo, run).catch((e) => log(`orch-loop: 남긴 임시 워크트리를 알리지 못했다: ${oneLine(e)}`))
        // 이 저장소의 루프가 꺼진 동안 다른 저장소의 루프가 지우고 알리지 못한 것
        if (i === 0 && run) await sendRemovedNotice(ctx.repo, run).catch((e) => log(`orch-loop: 지운 워크트리를 알리지 못했다: ${oneLine(e)}`))
        const sleptKey = run ? `cleanup-slept@${run}` : "cleanup-slept"
        const why = sweepReasons(done, readSweepFailures(cacheDir))
        const limited = why.limited === null ? null : { why: why.limited, startedAt: wallStart }
        if (limited !== null && why.other === null) {
          if (typeof ctx.previous[sleptKey] === "string") errors[sleptKey] = null
          report("cleanup", null, { run, limited })
          continue
        }
        const verdict = sweepVerdict(done, wallMs, monoMs, stageOf(cacheDir), typeof ctx.previous[sleptKey] === "string", activeMs)
        if (verdict.kind === "slept") {
          log(`WATCH-SLEPT cleanup: ${verdict.reason}`)
          errors[sleptKey] = verdict.reason
          continue
        }
        if (typeof ctx.previous[sleptKey] === "string") errors[sleptKey] = null
        report("cleanup", verdict.kind === "ok" ? null : verdict.reason, { run, output: done.stderr || done.stdout, detail: why.other, limited })
      } catch (e) {
        report("cleanup", oneLine(e), { run })
      }
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
  return { errors }
}
