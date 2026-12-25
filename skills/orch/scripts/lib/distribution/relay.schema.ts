// store/board/relay/<질문 번호>.json 의 형식. 읽고 쓰는 곳은 lib/distribution/relay-records.ts 다. 흐름은 lib/distribution/relay.ts, 판정은 core/relay.ts 가 맡는다.
// 번호는 `<받은 인계 번호>-q<순번>` 이다. 원격 인스턴스(role ask)와 맥(role relay)이 같은 형식을 쓴다.
// 잠금은 인계 기록과 같은 store/board/handoffs/.lock 이다. 바꾸는 쪽은 잠금 안에서 다시 읽고 고친 뒤, 옆 파일에 쓰고 rename 한다.
import type { AnswerType, ClosedBy, RelayKind } from "../../core/relay.ts"

export const STORED = {
  path: "store/board/relay/<질문 번호>.json",
  summary: "원격 인스턴스와 맥 사이에 전하는 질문 하나의 본문, 답, 송신 시각을 적는다.",
  cleanup: "원격 쪽은 보드 항목이 끝나거나 가져오기로 넘긴 뒤, 맥 쪽은 넘김 장부의 그 줄이 끝난 뒤 `cleanup.state_days` 가 지나면 정기 정리가 휴지통으로 옮긴다. 열린 질문은 옮기지 않는다.",
}

// open 에서 answered(맥의 답)나 closed(원격 세션, worker, 가져오기의 닫힘)로 바뀐다. 원격 쪽은 한 번만 바뀐다.
// 맥 쪽은 답한 뒤에도 늦은 답(RELAY-LATE), 닫힘 알림, 되돌아온 인계로 closed 가 되고, 원격이 더 높은 버전을 보내면 open 으로 다시 열린다
export type RelayState = "open" | "answered" | "closed"

// 보드 단계의 번호와 바꾸기 전 표시. mark 가 null 이면 표시가 없던 단계다
export type StepMark = { number: number; mark: "auto" | "ask" | "wait" | null; condition: string | null }

// 시각은 모두 ISO 8601 UTC 다
export type RelayRecord = {
  version: 1
  // 파일 이름과 같은 질문 번호
  id: string
  // 원격은 ask, 맥은 relay
  role: "ask" | "relay"
  // 인계 번호
  handoff: string
  // 넘긴 기능의 이슈 주소
  issue: string
  // 원격만. 보드 항목 id
  item?: string
  // 상대 id
  peer: string
  // decision(결정), confirm(확인), notice(알림)
  kind: RelayKind
  // 지금 버전. 본문을 바꿔 다시 물으면 오른다. 0 은 질문 없이 닫힘 알림이 먼저 온 기록이다
  rev: number
  // 지금 버전의 본문과 그 해시. 번호, 버전, 해시가 모두 같으면 같은 메시지다
  body: string
  hash: string
  // 맥만. 이슈 제목
  title?: string
  // 질문한 worker 의 dispatch 와 질문 메시지 id. 코디네이터가 스스로 묻는 질문(머지 보류, 범위 변경)은 없다
  worker?: { dispatch: string; message: string }
  state: RelayState
  // 원격은 적용한 답, 맥은 마지막으로 보낸 답이나 되물음이다. answerHash 는 그 해시다
  answer?: string
  answerHash?: string
  // 답하거나 닫은 쪽. mac(맥), session(원격 세션), worker, pull(가져오기)
  answeredBy?: "mac" | ClosedBy
  // 맥이 보낸 것이 답(answer)인지 되물음(followup)인지
  answerType?: AnswerType
  // 원격이 받은 되물음과 그 해시
  followup?: string
  followupHash?: string
  // 원격 쪽 질문의 송신, 다시 보냄, 받음 회신, 무응답 표시 시각
  sentAt?: string
  retriedAt?: string
  ackedAt?: string
  unreachableAt?: string
  // 맥 쪽 답의 송신, 다시 보냄, 받음 회신, 무응답 알림 시각
  answerSentAt?: string
  answerRetriedAt?: string
  answerAckedAt?: string
  answerNoticedAt?: string
  // 원격 쪽 닫힘 알림의 송신, 다시 보냄, 받음 회신, 무응답 알림 시각
  closedSentAt?: string
  closedRetriedAt?: string
  closedAckedAt?: string
  closedNoticedAt?: string
  // 닫은 쪽. 원격은 닫힘 알림에 적고, 맥은 그 알림이나 되돌아온 인계에서 읽는다
  closedBy?: ClosedBy
  // 다음 relayTick 이 바로 보낼 차례(true). 질문을 보내기 직전, 답이나 닫힘 알림의 송신 실패, 상대의 주소 변경 때 켜고 보내면 지운다
  resendDue?: boolean
  // 맥 쪽 승인 카드 id 와 카드를 올린 주 Run
  card?: string
  run?: string
  // 원격 쪽이 바꾼 보드 단계. 그 항목의 첫 열린 질문만 적고, 그 질문이 먼저 닫히면 열린 다른 질문의 기록으로 옮긴다
  stepMark?: StepMark
  // 원격 쪽에서 답을 worker 에게 전한 시각. 맥의 답이 있는데 이 칸이 없으면 틱마다 다시 전한다(relay.ts 의 deliverAnswers). worker 가 끝났다고 알린 뒤에는 멈추고 코디네이터가 맡는다.
  // 보낸 답이 갔는지 모르면(noticedRun 의 ` unsure`) 다시 보내지 않고 틱마다 메일함만 보아, 끝나지 않은 worker 의 메일함에 답이 보이면 적는다
  deliveredAt?: string
  // worker 에게 전하지 못했다고 알린 주 Run. 있으면 다시 알리지 않는다. worker 가 끝나기 전에 알렸으면 Run 뒤에 ` retrying` 을 붙이고, 끝났을 때 한 번 더 알린다.
  // 보낸 답이 갔는지 모르면 Run 뒤에 아래를 붙인다. 주 Run 이 바뀌면 새 Run 에 다시 알린다
  //   ` unsure`        보낸 직후 적는다. 아직 알리지 않았다는 뜻이라, 알림이 갈 때까지 틱마다 다시 낸다
  //   ` unsure told`   worker 화면을 확인하라는 알림이 그 Run 에 갔다. worker 가 끝나면 한 번 더 알린다
  //   ` unsure ended`  worker 가 끝났다는 알림까지 그 Run 에 갔다. 그 Run 에는 더 알리지 않는다
  noticedRun?: string
  // 맥 쪽 답이 비공개 낱말 검사에 걸린 횟수. 두 번째부터 원격 세션에서 답하라고 안내한다
  blocked?: number
  // 마지막으로 쓴 시각
  updatedAt: string
}

// 칸을 확인하지 않는다
export function parseRelay(value: unknown): RelayRecord {
  return value as RelayRecord
}
