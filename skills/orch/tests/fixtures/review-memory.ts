// 리뷰 요청과 회차 상한 테스트가 같은 프로세스에서 쓰는 GitHub 포트의 메모리 모델이다.
// 테스트는 봇 리뷰 GraphQL 의 PR 노드(pullRequest)를 지금 꼴 그대로 주고, run 으로 감싼 호출만 이 모델을 쓴다.
// 단 댓글은 posts 가 gh 구현이 넘길 명령줄(ghArgv.comment)로 돌려준다. 댓글 쓰기 실패는 failPosts 로 꾸민다.
import { ghArgv } from '../../scripts/lib/github/gh-port.ts'
import { MemoryGitHub } from '../../scripts/lib/github/memory.ts'
import type { MemoryFailure, MemoryReviews } from '../../scripts/lib/github/memory.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, RepoRef } from '../../scripts/lib/github/port.ts'

type Json = Record<string, unknown>

// GraphQL 연결({ nodes, pageInfo })에서 노드만 꺼낸다
function nodes(connection: unknown): Json[] {
  return ((connection as { nodes?: Json[] } | undefined)?.nodes) ?? []
}

// 봇 리뷰 GraphQL 의 PR 노드를 메모리 모델의 봇 리뷰 노드로 옮긴다. 연결이 아닌 칸은 PR 칸이다
export function reviewsFromPage(pullRequest: Json): MemoryReviews {
  const { comments, reviews, reviewThreads, timelineItems, ...pr } = pullRequest
  return { pr, comments: nodes(comments), reviews: nodes(reviews), reviewThreads: nodes(reviewThreads), timelineItems: nodes(timelineItems) }
}

export class ReviewGitHub extends MemoryGitHub {
  private postFailure: MemoryFailure | null = null

  constructor() {
    super()
    this.onEveryCall((method) => {
      if (method === 'pulls.comment' && this.postFailure) this.failNext(method, this.postFailure)
    })
  }

  // PR n 의 pr view 사실. 번호 없는 pr view 도 이 PR 을 고른다
  showPr(n: number, facts: PrFacts): this {
    this.state.prs[String(n)] = facts
    this.state.currentPr = String(n)
    return this
  }

  showReviews(n: number, pullRequest: Json): this {
    this.state.reviews[String(n)] = reviewsFromPage(pullRequest)
    return this
  }

  // 이 뒤의 댓글 쓰기를 모두 이 실패로 끝낸다. null 이면 성공한다
  failPosts(failure: MemoryFailure | null): this {
    this.postFailure = failure
    return this
  }

  allow(login: string, permission: string): this {
    this.state.permissions[login] = permission
    return this
  }

  // 단 댓글마다 gh 구현이 넘길 명령줄
  posts(): { argv: string[] }[] {
    return this.calls.filter((call) => call.method === 'pulls.comment').map((call) => {
      const [ref, n, body, read] = call.args as [RepoRef, number | string, string, { cwd: string }]
      return { argv: ghArgv.comment(ref, n, body, read).args }
    })
  }

  run<T>(action: () => T): T {
    return withGitHub(this, action)
  }
}
