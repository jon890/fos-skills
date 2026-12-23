// 검증을 등록했지만 독립 검증 판정을 모르는 옛 큐가 그 PR 을 갖고 있는지 본다(설계 docs/features/merge/verify-before-merge/design.md 의 "버전이 섞일 때").
// 그 큐는 시작할 때의 코드로 끝까지 돌아 보류를 보지 않고 머지한다. 옛 큐가 없으면 파일만 읽는다.
// 브랜치로 등록했으면 이미 열린 PR 에 연결해 번호를 얻는다. PR 을 조회하지 못하면 옛 큐를 모두 알린다

import { lastPull } from "../../core/verification.ts"
import { processes, repoQueues } from "../queue/queue-process.ts"
import { readTurns } from "../queue/queue-turn.ts"
import { linkVerification } from "./store.ts"

export function oldQueueWarnings(repo: string, branch: string, registered: number | null): { text: string; next: string }[] {
  const turns = readTurns(repo, () => true).filter((turn) => turn.verification !== 1)
  if (turns.length === 0) return []
  const linked = registered === null ? linkVerification(repo, branch) : null
  const pr = linked?.ok ? lastPull(linked.events ?? []) : registered
  if (pr === null && linked?.ok !== false) return []
  const old = turns.filter((turn) => pr === null || turn.prs.includes(pr))
  if (old.length === 0) return []
  const listed = processes()
  const running = listed && new Set(repoQueues(listed, repo).map((proc) => proc.pid))
  return old
    .filter(({ pid }) => !running || running.has(pid))
    .map(({ pid }) => ({
      text: `VERIFICATION-OLD-QUEUE ${pr ?? branch} 등록은 했지만 옛 버전의 머지 큐(pid ${pid})가 이 PR 을 검증 없이 머지할 수 있다`,
      next: `\`orch queue stop --pid ${pid}\` 로 멈추고 다시 건다`,
    }))
}
