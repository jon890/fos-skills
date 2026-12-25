// store/board/handoffs/<인계 번호>.json 의 형식. 읽고 쓰는 곳은 lib/distribution/handoff-records.ts 다. 흐름은 board/board-handoff.ts 가 맡는다.
// 번호는 `ho-<시각 14자리>-<영숫자>` 이고, 한 맥에서 보낸 인계와 받은 인계를 role 로 나눈다.
// 바꾸는 쪽(송신, --sync, 루프)은 모두 같은 폴더의 .lock 을 잡고 다시 읽어 고친 뒤, 옆 파일에 쓰고 rename 한다.

export const STORED = {
  path: "store/board/handoffs/<인계 번호>.json",
  summary: "맥 사이에 보내거나 받은 인계 하나의 상태와 상대, 브랜치, 다시 보내기와 가져오기 시각을 적는다.",
  cleanup:
    "끝난 기록도 기한까지 남겨 같은 인계가 다시 와도 회신만 보낸다. 정기 정리가 넘김 장부의 줄이나 받은 보드 항목까지 끝나고, 연결된 이슈도 닫히고, `cleanup.state_days` 가 지난 기록을 휴지통으로 옮긴다. 인계 준비 표시(`preparing`)만 `orch board handoff <항목> --prepare --cancel` 로 지운다.",
}

// 상대 인스턴스. id 는 머신 정책의 상대 id, environment 는 Orca 환경, coordinator 는 그쪽 코디네이터 터미널이다
export type Peer = { id: string; environment: string; coordinator: string }

// preparing(인계 준비 표시. 이슈 댓글과 메시지를 보내지 않았다) → recorded(기록만 남김. 넘김 댓글이나 전송이 끝나지 않았다)
//   → sent(전송함) → done(원본을 내렸거나 내리지 않기로 했다). preparing 은 `--prepare` 로만 만든다
export type SendState = "preparing" | "recorded" | "sent" | "done"

// registered(보드에 올림) → claimed(맡음 댓글을 달았다) → replied(회신을 보냈다. 작업을 시작할 수 있다)
export type ReceiveState = "registered" | "claimed" | "replied"

// 되돌림이 실패한 이유. 사람이 읽는 글은 handoff-records.ts 의 RETURN_REASONS 에 있다
export type ReturnReason = "no-word-list" | "private-words" | "commit" | "push" | "verification"

// 독립 검증 기록을 함께 넘기는 브랜치. prs 는 보드의 PR 줄에서 온 번호다
export type VerificationTarget = { branch: string; prs: number[] }

// 시각은 모두 ISO 8601 UTC 다
export type HandoffRecord = {
  version: 1
  // 파일 이름과 같은 인계 번호
  id: string
  role: "send" | "receive"
  // 보내는 쪽은 SendState, 받는 쪽은 ReceiveState 를 쓴다
  state: SendState | ReceiveState
  // 넘기는 기능의 GitHub 이슈 주소. 준비 표시는 이슈가 아직 없으면 빈 문자열이다
  issue: string
  // 업무 참조로 연결한 이슈면 task 다. 받는 쪽도 이 출처로 이슈를 연결한다
  issueSource?: "task"
  // 이 맥의 보드 항목 id
  item: string
  peer: Peer
  // 넘기는 브랜치와 커밋. 둘 다 빈 문자열이면 브랜치 없는 인계이고, 메시지에는 `-` 로 적는다
  branch: string
  commit: string
  // 한 문단 요약. 규칙은 handoff-records.ts 의 summaryProblem 이 본다
  summary: string
  // 이 인계로 처리한 Orca 메시지 id. 같은 메시지를 두 번 처리하지 않는다
  messages: string[]
  // 끝낸 결과 한 줄(원본 항목을 내렸는지, 되돌아왔는지)
  note?: string
  // 기록을 처음 만든 시각. 준비 표시에서 이어 간 기록은 송신을 시작한 시각이다. 없는 옛 기록은 updatedAt 으로 읽는다
  recordedAt?: string
  // 다시 보낸 시각과 무응답을 알린 시각. 검증 기록을 넣어 보낸 인계는 사람이 보냈어도 무응답을 한 번 알리고, 사람이 다시 보내면 noticedAt 을 지워 다시 알린다
  retriedAt?: string
  noticedAt?: string
  // 상주 루프가 넘긴 인계다. 루프는 이 칸이 true 인 기록만 다시 보내고, 그래도 회신이 없으면 한 번 알린다. 사람이 보낸 인계는 사람이 다시 시도한다
  auto?: boolean
  // 받은 기록에만 있다. 이 맥이 넘겼던 이슈가 되돌아왔다(docs/features/orch/instance-distribution/design.md)
  returned?: boolean
  // 가져오기 칸. 흐름은 docs/features/orch/instance-distribution/design.md 의 「가져오기」 다.
  // 보낸 기록은 맥이 가져오기를 요청한 시각, 받은 기록은 그 요청을 받은 시각
  pullRequestedAt?: string
  // 보낸 기록. 요청을 다시 보낸 시각, 무응답을 알린 시각, 되돌아온 인계나 되돌림 실패를 받은 시각
  pullRetriedAt?: string
  pullNoticedAt?: string
  pullSettledAt?: string
  // 받은 기록. 되돌림 송신을 마친 시각
  pullDoneAt?: string
  // 받은 기록. 마지막으로 알린 되돌림 실패 이유. 같은 이유는 다시 알리지 않는다. 맥이 가져오기를 다시 요청하면 지운다
  pullFailedReason?: ReturnReason
  // 자동 인계가 함께 보낸 지시서 본문. 다시 보낼 때 메시지 헤더에 넣는다. 없으면 칸을 생략한다
  specs?: string[]
  // 보낸 기록에만 있다. 넘기는 기능에서 아는 브랜치 전부와 그 PR 번호다. 메시지를 만들기 전에 저장하고, 저장한 뒤로 이 맥은 그 브랜치의 PR 을
  // 자동 머지하지 않고(loop/pr-ownership.ts) 검증을 새로 적지 않는다(lib/verification/store.ts). 기능이 되돌아와 이 맥이 다시 맡으면 지운다
  verificationTargets?: VerificationTarget[]
  // 보낸 기록과 받은 기록에 있다. 검증 기록이 실제로 메시지에 든 브랜치이고, 자동 머지의 담당 판정(loop/pr-ownership.ts)이 대표 브랜치와 함께 읽는다
  verifiedBranches?: string[]
  // 2 면 검증 기록을 넣어 보낸 인계다
  messageVersion?: 2
  // messageVersion 이 2 인 메시지를 마지막으로 보낸 시각. 회신 없음 알림(noReplyDue)이 읽는다
  sentAt?: string
  // 제외한 PR(`orch board ignore`) 칸. 흐름은 board/board-handoff.ts 가 갖는다. 옛 버전이 쓴 기록에는 없고, 없으면 제외를 풀지 않는다.
  // 보낸 기록. 보낼 때마다 메시지에 들어 있던 PR 번호. 되돌아온 목록에 이 가운데 없는 번호가 있으면 상대가 제외를 푼 것이다
  ignoredSent?: string[]
  // 받은 기록. 메시지에서 받아 이 맥에 제외한 것으로 적은 PR 번호. 빈 목록은 받은 번호가 없었다는 뜻이다
  ignoredAdopted?: string[]
  // 마지막으로 쓴 시각
  updatedAt: string
}

// 칸을 확인하지 않는다
export function parseHandoff(value: unknown): HandoffRecord {
  return value as HandoffRecord
}
