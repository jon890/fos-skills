// 주인 없이 남은 워크트리와 브랜치를 판정해 기록한다(--orphans). 아무것도 지우거나 닫지 않는다.
// --apply 가 없으면 기록을 쓰지 않고 판정만 낸다. 알림은 상주 루프가 기록을 읽어 보낸다(lib/cleanup/orphan-notice.ts).

import { appendHistory, loadEntries, saveEntries, updateEntries, withOrphanLock, type Judged } from "../../lib/cleanup/orphan-record.ts"
import { loadConfig } from "../../lib/config.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { collectOrphans, type Target } from "./orphan-collect.ts"

const LABEL = { delete: "지울 대상", notify: "알림 대상", keep: "남김" } as const

export function judged(target: Target): Judged {
  const { key, verdict, fingerprint, path, branch, tip, ahead, dirtyCount, lastCommitAt, keptIgnored, lost } = target
  return { key, verdict, fingerprint, path, branch, tip, ahead, dirty: dirtyCount, lastCommitAt, kept: keptIgnored, lost }
}

function cycleMs(repo: string): number {
  const pipeline = loadConfig(repo).pipeline as { slow_sec?: unknown } | undefined
  const seconds = Number(pipeline?.slow_sec)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0
}

export async function cleanupOrphans(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { repo, args, log } = ctx
  if (!args.orphans) return {}
  const work = async () => {
    const collected = await collectOrphans({ repo, base: args.base, allWorkers: args.allWorkers })
    if (!collected.ok) return log(`주인 없음 건너뜀: ${collected.reason}`)
    const targets = collected.targets
    const update = updateEntries(loadEntries(repo), targets.map(judged), Date.now(), cycleMs(repo))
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
    if (!args.apply) return
    saveEntries(repo, update.entries)
    appendHistory(repo, update.history)
  }
  try {
    // 기록을 쓰지 않는 실행은 잠금 파일도 만들지 않는다
    if (!args.apply) await work()
    else if (!(await withOrphanLock(repo, work))) log("주인 없음 건너뜀: 다른 실행이 판정하고 있다")
  } catch (e) {
    // 이 단계의 실패가 뒤 정리를 막지 않는다
    log(`주인 없음 건너뜀: ${(e as Error).message.split("\n")[0]}`)
  }
  return {}
}
