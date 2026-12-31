import type { Branch, Target } from "../../core/review-only.ts"
import type { Action, Attempt, Outcome } from "../pr/write-record.schema.ts"

// 작업자가 보내는 것은 작업 종류와 실행기가 발급한 요청 번호뿐이다.
// 실행기는 번호에 묶인 불변 작업을 확인한다. 실행할 때에도 실제 ref와 oid를 조건으로 건다.
export type Request = { action: Action; id: string }
export type Evidence = {
  assignment: string
  cwd: string
  remote: string
  ref: string
  hints: Partial<Target>[]
  oid: string
  readOnlyTree: true
  noWriteCredentials: true
  brokerOnly: true
  permitted: true
}
export type Reply = { outcome: Outcome; created?: { url: string; oid: string } }
export type Executor = {
  inspect: (request: Request) => Evidence | null
  execute: (attempt: Readonly<Attempt>, head: Readonly<Branch>) => Reply
  // 이미 보낸 요청의 증거만 읽는다. 재시도하지 않는다.
  observe: (attempt: Readonly<Attempt>, head: Readonly<Branch>) => Reply
}

// 현재 시작 채널과 재개 명령, 클라우드 제공자는 격리 증거와 개별 작업 통로를 함께 제공하지 않는다.
// 작업자 환경 변수나 지시서로 이 표를 바꿀 수 없다.
export const executors: Readonly<Record<"local" | "remote" | "cloud", Executor | null>> = Object.freeze({ local: null, remote: null, cloud: null })
