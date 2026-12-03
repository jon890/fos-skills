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

const ACTIVE_STATUSES = ['queued', 'in_progress', 'waiting', 'requested', 'pending'] as const
const ACTIVE = new Set<string>(ACTIVE_STATUSES)
// 끝나지 않은 실행은 상태마다 따로 조회하고 페이지를 넘긴다. 뒤에 생긴 실행이 많아도 오래 도는 실행을 놓치지 않게 하려는 것이다(PR 742 리뷰).
// 한 상태에서 MAX_PAGES 쪽을 넘으면 거기서 멈춘다. 끝나지 않은 실행이 그만큼 쌓인 일은 없었다
const PER_PAGE = 100
const MAX_PAGES = 5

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
    for (const status of ACTIVE_STATUSES) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const got = ghJson<{ workflow_runs?: WorkflowRun[] }>(['api', '--hostname', target.host,
          `repos/${target.slug}/actions/workflows/${encodeURIComponent(workflow)}/runs?status=${status}&per_page=${PER_PAGE}&page=${page}`], { cwd: repo, cache: false })
        if (!got.ok) {
          errors.push(got.error)
          break
        }
        const rows = Array.isArray(got.data?.workflow_runs) ? got.data.workflow_runs : []
        runs.push(...activeRunsOf(workflow, rows, head, title))
        if (rows.length < PER_PAGE) break
      }
    }
  }
  const seen = new Set<string>()
  return { runs: runs.filter((run) => {
    const key = `${run.workflow}:${run.id ?? ''}:${run.status}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }), errors: [...new Set(errors)] }
}
