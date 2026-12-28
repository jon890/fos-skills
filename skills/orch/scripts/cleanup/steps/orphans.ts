// 주인 없이 남은 워크트리와 브랜치를 판정해 기록하고(--orphans), 앞 차례에 지울 예정으로 적은 것을 지운다(orphan-delete.ts).
// 임시 워크트리(브랜치 없는 워크트리)도 여기서 판정한다. 설정 cleanup.orphan.delete 가 거짓이면 기록만 한다.
// 조건이 찬 남김 표시를 푸는 것(keep-marks.ts)과 끝난 worker 의 빈 터미널을 닫는 것(ended-shells.ts)도 여기서 부른다.
// --apply 가 없으면 기록을 쓰지 않고 판정만 낸다. 알림은 상주 루프가 기록을 읽어 보낸다(lib/cleanup/orphan-notice.ts).
// 루프가 꺼진 다른 저장소(--other-repo)에서는 알릴 루프가 없으므로 이 단계가 판정 뒤에 알림까지 보낸다.

import { appendHistory, deletable, loadEntries, releasedByLoop, saveEntries, updateEntries, withOrphanLock, type Judged } from "../../lib/cleanup/orphan-record.ts"
import { busyNow, keptCause, keptWhy } from "../../lib/cleanup/orphan-judge.ts"
import { sendOtherRepoNotice } from "../../lib/cleanup/orphan-notice.ts"
import { loopPresent, OTHER_REPO_CYCLE_MS } from "../../lib/cleanup/orphan-repos.ts"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../../lib/config.ts"
import { defaultBase } from "../../lib/git.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { collectOrphans, type Target } from "./orphan-collect.ts"
import { closeEndedShells } from "./ended-shells.ts"
import { releaseMarks } from "./keep-marks.ts"
import { deleteOrphans, deletionOff } from "./orphan-delete.ts"

const LABEL = { delete: "지울 대상", notify: "알림 대상", keep: "남김" } as const

export function judged(target: Target): Judged {
  const { key, verdict, fingerprint, path, branch, tip, ahead, dirtyCount, lastCommitAt, keptIgnored, lost, temp, stuck, checks, saves, pushed } = target
  const made = temp?.record
  const facts = {
    key,
    verdict,
    fingerprint,
    path,
    branch,
    tip,
    ahead,
    dirty: dirtyCount,
    lastCommitAt,
    kept: keptIgnored,
    lost,
    stuck,
    cause: keptCause(checks, verdict, pushed),
    saves: saves.length > 0,
  }
  return {
    ...facts,
    ...(temp && {
      temp: {
        run: made?.run ?? null,
        reason: made?.reason ?? null,
        left: temp.left,
        rest: temp.rest.length,
        why: keptWhy(checks, verdict),
        finished: temp.finished,
        busy: busyNow(checks),
        cut: temp.cut,
      },
    }),
  }
}

// 조건이 차서 표시를 푼 임시 워크트리는 생성 기록의 조건이 끝났어도 유예를 거친다
function freshStart(repo: string, row: Judged): Judged {
  return row.temp?.finished && row.path !== null && releasedByLoop(repo, row.path) ? { ...row, temp: { ...row.temp, finished: false } } : row
}

// 다른 저장소는 30분에 한 번 본다(loop/steps/orphan-repos.ts). 틀린 slow_sec 은 루프처럼 거절해 던진다
function cycleMs(repo: string, otherRepo: boolean): number {
  if (otherRepo) return OTHER_REPO_CYCLE_MS
  return (readKeys(loadConfig(repo), "pipeline", ["slow_sec"]).slow_sec ?? 0) * 1000
}

export async function cleanupOrphans(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { repo, args, log } = ctx
  if (!args.orphans) return {}
  const work = async () => {
    // 부른 뒤 잠금을 잡기까지 그 저장소의 루프가 켜졌으면 그 루프가 맡는다
    const present = args.otherRepo ? loopPresent(repo) : null
    if (present) return log(`주인 없음 건너뜀: ${present}`)
    await judgeAndDelete()
    // 지우는 일이 먼저다. 다른 저장소에서는 남은 시간에만 본다
    await closeEndedShells(ctx)
  }
  const judgeAndDelete = async () => {
    const base = args.otherRepo ? defaultBase(repo) : args.base
    if (base === null) return log("주인 없음 건너뜀: origin/HEAD 를 읽지 못해 기준 브랜치를 모른다")
    const before = loadEntries(repo)
    const collected = await collectOrphans({ repo, base, allWorkers: args.allWorkers, missingAsBranch: args.otherRepo, skipVerify: args.otherRepo, cutBefore: (key) => before[key]?.temp?.cut ?? [] })
    if (!collected.ok) return log(`주인 없음 건너뜀: ${collected.reason}`)
    const targets = collected.targets
    const now = Date.now()
    const update = updateEntries(
      before,
      targets.map((target) => freshStart(repo, judged(target))),
      now,
      cycleMs(repo, args.otherRepo),
    )
    const count = { delete: 0, notify: 0, keep: 0, owned: 0, marked: 0 }
    let unsure = 0
    for (const { key, verdict } of targets) {
      count[verdict.kind] += 1
      if (verdict.unknown) unsure += 1
      if (verdict.kind === "owned" || verdict.kind === "marked") continue
      const planned = verdict.kind === "delete" && update.entries[key]?.would_delete_at
      log(`주인 없음 ${planned ? "지울 예정" : LABEL[verdict.kind]} ${key}${verdict.reasons.length ? `: ${verdict.reasons.join(", ")}` : ""}`)
    }
    log(`주인 없음 합계 지울대상=${count.delete} 알림대상=${count.notify} 남김=${count.keep} 주인있음=${count.owned} 표시=${count.marked} 모름=${unsure}`)
    if (args.apply) {
      saveEntries(repo, update.entries)
      appendHistory(repo, update.history)
    }
    // 판정한 뒤에 푼다. 이번 판정은 표시한 것으로 보고 항목을 지웠으므로, 다음 차례가 유예를 처음부터 센다
    releaseMarks(repo, update.entries, args.apply, log)
    if (!args.apply) return
    const ready = targets.filter(({ key }) => deletable(before[key], update.entries[key], now))
    if (!ready.length) return
    // 설정으로 껐거나, 판정하는 사이 폴더 이름을 바꾸기 시작했으면 지우지 않는다
    const off = deletionOff(repo)
    if (off) return log(`주인 없음 지우지 않고 기록만 한다: ${off}`)
    await deleteOrphans(ctx, state, base, ready, update.entries)
  }
  try {
    // 기록을 쓰지 않는 실행은 잠금 파일도 만들지 않는다
    if (!args.apply) await work()
    else if (!(await withOrphanLock(repo, work))) log("주인 없음 건너뜀: 다른 실행이 판정하고 있다")
    else if (args.otherRepo) {
      const sent = await sendOtherRepoNotice(repo, args.noticeRun)
      if (sent.notified) log(`주인 없음 알림: ${sent.notified}개`)
      for (const reason of sent.failed) log(`주인 없음 알림 실패: ${reason}`)
    }
  } catch (e) {
    // 이 단계의 실패가 뒤 정리를 막지 않는다
    log(`주인 없음 건너뜀: ${(e as Error).message.split("\n")[0]}`)
  }
  return {}
}
