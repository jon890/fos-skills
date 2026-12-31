// store/board/requests/R<n>.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/requests.ts 다. 상태 전이는 core/main-coordinator.ts 가 정한다.
// 설계: docs/features/orch/orch-main-coordinator/design.md 「요청 기록」. 조회 응답의 형식은 lib/coordinator/requests.ts 의 RequestResponse 다.
// 요청 기록은 받는 저장소에만 있고 보낸 저장소에는 보드 항목만 있다(docs/features/orch/orch-main-coordinator/design.md 의 결정 표).
// 생성 뒤에는 `orch request` 명령, `finish-pr` 의 자동 완료, 루프의 알림과 보드 복구가 R<n>.json.lock 안에서 다시 읽고 쓴다.
import { REQUEST_STATES, type RequestState } from "../../core/main-coordinator.ts"

export const STORED = {
  path: "store/board/requests/R<n>.json",
  summary: "이 저장소가 다른 메인에게서 받은 요청 하나의 상태, 답 이력, 범위, 결과를 적는다.",
  cleanup:
    "정기 정리가 끝난 지 `cleanup.state_days` 가 지난 요청을 `closed.json` 에 적은 뒤 휴지통으로 옮긴다. 보낼 것이 남았거나 받은 보드 항목이 끝나지 않은 요청은 남긴다. 받는 메인에게 보내는 알림을 Orca 가 거절하면 만든 원본을 바로 지운다.",
}

// 답 하나. 보냄과 답을 적을 때마다 한 줄씩 쌓는다. 같은 상태로 다시 답해도 쌓는다
export type RequestHistory = {
  // 적은 시각(ISO 8601 UTC)
  at: string
  state: RequestState
  reason: string | null
  // 답한 Run. 첫 줄은 보낸 Run 이다
  run: string | null
}

// success(배포 성공), not_required(배포 없음), unknown(확인하지 못함)
const DEPLOYMENTS = ["success", "not_required", "unknown"] as const
type Deployment = (typeof DEPLOYMENTS)[number]

export type RequestResult = {
  // 머지한 PR 주소. 겹치지 않는다
  merged_prs: string[]
  deployment: Deployment
  // 결과 요약. 지식 후보 절을 고정했으면 끝에 같은 절이 붙는다. 공개 지식 요청(delivery_id 가 `knowledge-public-` 으로 시작)은
  // 후보마다 `<후보 id>\t<넘김 | 뺌 | 미반영>\t<PR 주소나 이유>` 줄이다
  summary: string | null
}

// PR 하나의 머지와 배포 근거
export type PrEvidence = {
  // PR 주소
  url: string
  merge_commit: string
  deployment: Deployment
  // 배포를 확인한 커밋. deployment 가 success 일 때만 있고 그 밖에는 null 이다
  deploy_commit: string | null
  // 배포가 실패했거나 시간이 지났다. deployment 가 unknown 일 때만 둔다
  deploy_verdict?: "failure" | "timeout"
}

// 범위 변경 제안 하나
export type ScopeProposal = {
  proposal_id: string
  scope_version: number
  // 제안한 범위 본문
  body: string
  decision: "pending" | "accepted" | "rejected"
  // 결정한 이유. pending 이면 null
  reason: string | null
}

// 알릴 쪽. to 는 받는 쪽, from 은 보낸 쪽이다
export type ScopeNotice = "to" | "from"

// 시각은 모두 ISO 8601 UTC 다
export type RequestRecord = {
  // `R<n>`
  id: string
  number: number
  // 받는 저장소
  repo: string
  title: string
  body: string
  // sent, accepted, held, rejected, done, failed
  state: RequestState
  // 마지막 답의 이유
  reason: string | null
  // 보낸 저장소, Run, 터미널. Run 없이 보낸 요청은 run 이 null 이다. 연동 요청은 호출에서 `--run` 을 생략하면 셸의 Run 과 관계없이 null 로 적는다.
  // run 이 null 이면 답과 범위 알림을 보낸 쪽 대기에 넣지 않는다
  from: { repo: string; run: string | null; terminal: string | null }
  // 받는 메인의 Run. 보낸 때의 값이고, 연동 요청처럼 나중에 전달하면 전달을 마친 때의 메인으로 바꾼다
  to_run: string
  created_at: string
  updated_at: string
  // 받음 답이 없다고 알린 시각(REQUEST-NO-ACK). 보내기가 성공한 뒤에 적는다. 보낸 세션에 Run 이 없으면 알릴 곳이 없어 보내지 않고 적는다
  ack_notice_at: string | null
  // 받는 쪽과 보낸 쪽의 보드 항목 id. 새 id 는 `req-<받는 저장소 이름>-<n>` 이고, 두 저장소가 같은 보드를 쓰면 from 은 null 이다.
  // pending 은 아직 보드에 반영하지 못한 쪽이다. 옛 기록은 id 가 `req-<n>` 이고 pending 이 없을 수 있다
  // retry 는 일반 요청에서 설정이 깨져 보드 파일을 찾지 못한 쪽이다. 루프가 알림 없이 보드만 다시 쓰고 뺀다. 연동 요청은 pending 이 같은 일을 해 두지 않는다
  board: { to: string; from: string | null; pending?: Array<"to" | "from">; retry?: Array<"to" | "from"> }
  history: RequestHistory[]
  // 연동 요청의 전송 ID. 받는 저장소, from.repo, from.run(null 포함), 이 값이 모두 같으면 같은 전송이다. 제목과 본문까지 같으면 기존 요청 번호를 돌려주고, 다르면 거절한다.
  // `knowledge-public-` 으로 시작하는 공개 지식 요청은 보드 항목과 받는 메인 알림 없이 전달로 적는다. 받는 메인의 공개 처리가 후보마다 결과를 정한 뒤 한 번 답하고, `finish-pr` 은 이 요청을 닫지 않는다
  delivery_id?: string
  // 연동 요청이 받는 메인에게 전달됐는지. 기존 요청도 알림이 시간 초과되거나 영수증 id 가 없으면 delivery_id 없이 pending 을 남기고, 루프가 전달을 확인하면 이 칸을 지운다
  delivery_state?: "pending" | "delivered"
  // 패널에서만 쓴다. 발송 전에 checking을 남기고 명시적으로 거절된 경우만 ready로 되돌린다.
  panel_notice?: "ready" | "checking"
  // 공개 응답이 바뀌면 올린다. 없으면 1 로 읽는다
  response_version?: number
  // 결과. 끝나기 전에도 PR 근거(pr_evidence)를 적을 때 그 근거로 고친다. 근거도 결과도 없는 기록과 옛 기록에는 없다
  result?: RequestResult
  pr_evidence?: PrEvidence[]
  // 지금 범위의 버전과 본문. 없으면 버전 1 이고 본문은 body 다
  scope_version?: number
  scope_body?: string
  scope_proposals?: ScopeProposal[]
  // 받는 쪽이 작업에 반영한 범위 버전. 없으면 1 이다. scope_version 보다 클 수 없다
  applied_scope_version?: number
  // 범위 알림을 다시 보낼 쪽
  pending_scope_notices?: ScopeNotice[]
  // 연동 요청에서 아직 보내지 못한 답 이력
  pending_replies?: RequestHistory[]
  // 마무리의 자동 완료를 보내지 못했을 때 남긴다. 루프의 steps/requests.ts 가 다음 틱에 다시 보낸다
  pending_done?: { reason: string; at: string } | null
  // 이 요청으로 올린 기능 항목의 GitHub 이슈 주소(lib/board/issues.ts). 요청 조회와 응답이 보인다
  issue?: string
  // done, failed 로 닫을 때 고정한 지식 후보 절의 줄과 고정한 시각. 닫은 뒤 후보를 바꿔도 다시 만들지 않는다(docs/features/knowledge/knowledge-harvest/spec.md DECISION16)
  knowledge?: { lines: string[]; at: string }
}

// 목록과 조회가 쓰는 느슨한 확인. 머리 칸만 본다. 틀리면 읽는 쪽이 없는 요청으로 보거나 이유를 돌려준다
export function isRequest(value: unknown): value is RequestRecord {
  const r = value as RequestRecord
  return (
    !!r &&
    typeof r.id === "string" &&
    typeof r.number === "number" &&
    typeof r.title === "string" &&
    REQUEST_STATES.includes(r.state) &&
    !!r.from &&
    typeof r.from.repo === "string" &&
    (r.from.run === null || typeof r.from.run === "string")
  )
}

function validHistory(value: unknown): value is RequestHistory {
  const h = value as RequestHistory | null
  return !!h && typeof h.at === "string" && REQUEST_STATES.includes(h.state) && (h.reason === null || typeof h.reason === "string") && (h.run === null || typeof h.run === "string")
}

function isVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

const PR_URL = /^https?:\/\/[^/\s]+\/[^\s?#]+\/pull\/\d+$/
const DEPLOYMENT_VALUES = "success, not_required, unknown"
const PR_URL_FORM = "PR URL 형식(https://호스트/소유자/저장소/pull/번호)"

// 맞으면 null 이다. 틀리면 사용 오류에 붙일 문장이고, 틀린 칸 이름과 deployment 허용 값, PR URL 형식을 적는다
export function validResult(value: unknown): string | null {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  if (!record) return `result 가 객체가 아니다. deployment 는 ${DEPLOYMENT_VALUES} 중 하나이고 merged_prs 는 ${PR_URL_FORM} 이다`
  const problems: string[] = []
  const prs = record.merged_prs
  const prsOk = Array.isArray(prs) && prs.every((url) => typeof url === "string" && PR_URL.test(url)) && new Set(prs).size === prs.length
  if (!prsOk) problems.push("merged_prs")
  if (typeof record.deployment !== "string" || !(DEPLOYMENTS as readonly string[]).includes(record.deployment)) problems.push("deployment")
  if (!(record.summary === null || (typeof record.summary === "string" && !!record.summary.trim()))) problems.push("summary")
  if (problems.length === 0) return null
  return `${problems.join(", ")} 칸이 틀렸다. deployment 는 ${DEPLOYMENT_VALUES} 중 하나이고 merged_prs 는 ${PR_URL_FORM} 이다`
}

function validScope(value: ScopeProposal): boolean {
  return (
    !!value &&
    typeof value.proposal_id === "string" &&
    !!value.proposal_id.trim() &&
    isVersion(value.scope_version) &&
    typeof value.body === "string" &&
    !!value.body.trim() &&
    (value.decision === "pending" ? value.reason === null : (value.decision === "accepted" || value.decision === "rejected") && typeof value.reason === "string" && !!value.reason.trim())
  )
}

function validEvidence(value: PrEvidence): boolean {
  return (
    !!value &&
    typeof value.url === "string" &&
    typeof value.merge_commit === "string" &&
    DEPLOYMENTS.includes(value.deployment) &&
    (value.deployment === "success" ? typeof value.deploy_commit === "string" && !!value.deploy_commit : value.deploy_commit === null) &&
    (value.deploy_verdict === undefined || (value.deployment === "unknown" && ["failure", "timeout"].includes(value.deploy_verdict)))
  )
}

// 답하고 고칠 때 쓰는 엄격한 확인. isRequest 를 통과한 기록의 나머지 칸을 본다. 틀리면 읽는 쪽이 던진다
export function isIntactRequest(r: RequestRecord): boolean {
  return !(
    typeof r.repo !== "string" ||
    typeof r.body !== "string" ||
    !(r.reason === null || typeof r.reason === "string") ||
    typeof r.to_run !== "string" ||
    !Array.isArray(r.history) ||
    !r.history.length ||
    !r.history.every(validHistory) ||
    (r.pending_replies !== undefined && (!Array.isArray(r.pending_replies) || !r.pending_replies.every(validHistory))) ||
    typeof r.board?.to !== "string" ||
    !(r.board.from === null || typeof r.board.from === "string") ||
    (r.board.pending !== undefined && (!Array.isArray(r.board.pending) || r.board.pending.some((s) => s !== "to" && s !== "from"))) ||
    (r.board.retry !== undefined && (!Array.isArray(r.board.retry) || r.board.retry.some((s) => s !== "to" && s !== "from"))) ||
    (r.response_version !== undefined && (!Number.isSafeInteger(r.response_version) || r.response_version < 1)) ||
    (r.knowledge !== undefined && (!r.knowledge || !Array.isArray(r.knowledge.lines) || !r.knowledge.lines.every((line) => typeof line === "string") || typeof r.knowledge.at !== "string")) ||
    (r.issue !== undefined && (typeof r.issue !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/.test(r.issue))) ||
    (r.result !== undefined && validResult(r.result) !== null) ||
    (r.pr_evidence !== undefined && (!Array.isArray(r.pr_evidence) || !r.pr_evidence.every(validEvidence))) ||
    (r.scope_version !== undefined && !isVersion(r.scope_version)) ||
    (r.scope_body !== undefined && (typeof r.scope_body !== "string" || !r.scope_body.trim())) ||
    (r.applied_scope_version !== undefined && (!isVersion(r.applied_scope_version) || r.applied_scope_version > (r.scope_version ?? 1))) ||
    (r.scope_proposals !== undefined && (!Array.isArray(r.scope_proposals) || !r.scope_proposals.every(validScope))) ||
    (r.pending_scope_notices !== undefined && (!Array.isArray(r.pending_scope_notices) || r.pending_scope_notices.some((side) => side !== "to" && side !== "from"))) ||
    (r.panel_notice !== undefined && (!r.delivery_id || (r.panel_notice !== "ready" && r.panel_notice !== "checking"))) ||
    (r.delivery_id !== undefined &&
      (typeof r.delivery_id !== "string" || !r.delivery_id.trim() || (r.delivery_state !== "pending" && r.delivery_state !== "delivered") || r.response_version === undefined))
  )
}
