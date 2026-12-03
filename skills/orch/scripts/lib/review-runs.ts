// 리뷰 체크를 쓰는 워크플로(queue.auto_review.review_workflows)의 실행 가운데 이 PR 에서 아직 끝나지 않은 것을 읽는다.
// queue/gate.ts 머리 주석의 「리뷰 워크플로 대기」 가 쓴다. 판정(core/auto-merge.ts 의 judgeReview)은 이 값을 보지 않는다.
//
// 같은 PR 의 실행:
//   - head_sha 가 지금 HEAD 인 실행(pull_request 이벤트)
//   - issue_comment 이벤트이고 display_title 이 PR 제목과 같은 실행. 댓글(`/review`)로 다시 돈 실행은 head_sha 가
//     기본 브랜치 끝이라 HEAD 로 찾지 못하고, GitHub 가 PR 제목을 display_title 로 둔다(2026-12-03 GHES 실측)
//   제목이 같은 다른 PR 의 실행도 같은 PR 로 볼 수 있다. 이 값은 기다릴지만 정하고 통과로 보지 않으니 더 기다리는 쪽으로 틀린다.
// 끝나지 않은 실행: status 가 queued, in_progress, waiting, requested, pending 이다.
// 조회 실패는 실행이 없는 것으로 보고 이유를 돌려준다. 기다리지 않고 원래 판정으로 넘긴다.

import { ghJson } from './gh.ts'

export type WorkflowRun = { id?: number; status?: string; event?: string; head_sha?: string; display_title?: string }
export type ActiveRun = { workflow: string; id: number | null; status: string }

const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending'])
// 한 번에 읽는 최근 실행 수. 진행 중인 실행은 목록 앞에 있어 이 정도면 충분하다
const PER_PAGE = 20

// 머리 주석의 「같은 PR 의 실행」 과 「끝나지 않은 실행」
export function activeRunsOf(workflow: string, runs: readonly WorkflowRun[], head: string, title: string | null): ActiveRun[] {
  return runs.filter((run) => ACTIVE.has(run.status ?? '') &&
    (run.head_sha === head || (run.event === 'issue_comment' && title !== null && title !== '' && run.display_title === title)))
    .map((run) => ({ workflow, id: typeof run.id === 'number' ? run.id : null, status: run.status ?? '' }))
}

export function activeReviewRuns(repo: string, target: { host: string; slug: string }, head: string, title: string | null,
  workflows: readonly string[]): { runs: ActiveRun[]; errors: string[] } {
  const runs: ActiveRun[] = []
  const errors: string[] = []
  for (const workflow of new Set(workflows)) {
    const got = ghJson<{ workflow_runs?: WorkflowRun[] }>(['api', '--hostname', target.host,
      `repos/${target.slug}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=${PER_PAGE}`], { cwd: repo, cache: false })
    if (!got.ok) errors.push(got.error)
    else runs.push(...activeRunsOf(workflow, Array.isArray(got.data?.workflow_runs) ? got.data.workflow_runs : [], head, title))
  }
  return { runs, errors }
}
