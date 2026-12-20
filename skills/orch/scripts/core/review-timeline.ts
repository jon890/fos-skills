// PR 타임라인(timelineItems)을 읽는 공용 판정. core/merge-readiness.ts 의 봇 한도 판정과
// lib/review/review-bot.ts 의 봇 리뷰 요청 판정이 같은 기준을 쓰도록 한곳에 둔다.
//
// 타임라인 순서가 시각보다 믿을 만하다. 댓글 시각은 서버마다 어긋나고, 커밋 push 와 리뷰어 지정은 시각이 없다.

export type TimelineActor = { __typename: string; login?: string } | null
export type TimelineItem = {
  __typename: string
  id?: string
  commit?: { oid: string }
  afterCommit?: { oid: string } | null
  requestedReviewer?: TimelineActor
}

// 그 항목이 PR 에 들인 커밋. 새 커밋 push 와 force push 만 커밋을 갖는다
export function timelineCommit(item: TimelineItem): string | undefined {
  if (item.__typename === 'PullRequestCommit') return item.commit?.oid
  if (item.__typename === 'HeadRefForcePushedEvent') return item.afterCommit?.oid
  return undefined
}

// 그 봇을 리뷰어로 지정한 상태로 끝나는가. 그 봇의 마지막 지정 사건(지정 또는 해제)이 지정이면 참이다.
// login 은 소문자로 맞춘 봇 계정 이름이다(작성자 비교는 대소문자를 가리지 않는다)
export function botReviewAssigned(items: readonly TimelineItem[], login: string): boolean {
  const assignment = items.findLast(
    (item) =>
      (item.__typename === 'ReviewRequestedEvent' || item.__typename === 'ReviewRequestRemovedEvent') &&
      item.requestedReviewer?.__typename === 'Bot' &&
      item.requestedReviewer.login?.toLowerCase() === login,
  )
  return assignment?.__typename === 'ReviewRequestedEvent'
}
