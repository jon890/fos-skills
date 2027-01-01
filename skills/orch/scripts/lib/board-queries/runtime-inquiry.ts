import { createHash, randomUUID } from "node:crypto"
import { inquiryToken, issueInquiryTicket } from "../../../../../modules/work-board/view/inquiry.ts"
import { cardData } from "../../../../../modules/work-board/view/index.ts"
import { prNumbers } from "../../../../../modules/work-board/pulls.ts"
import { board } from "../../dashboard/board-data/source.ts"
import { inquiryRoot, type InquiryInput } from "../coordinator/inquiry-delivery.ts"
import { deliverInquiry, registerInquiry } from "../coordinator/requests.ts"
import { accessible } from "./runtime-request.ts"
import { runtimeSource } from "./runtime-source.ts"

// 창마다 서버가 보유한다. root와 itemId는 선택 검증을 마친 원본에서만 받는다.
// 직전 종결 번호는 화면이 확인한 서버 이력에서 가져온다. 이전 선택으로 돌아와도 세대는 바뀌어야 한다.
export function bindItemInquiry(root: string, itemId: string, selection: () => string, previous: number, inspect = runtimeSource) {
  const resolve: InquiryInput["resolve"] = () => {
    const registry = inspect()
    if (!registry.ok) return null
    const rows = registry.repos.filter((r) => r.root === root)
    const current = rows[0]
    if (rows.length !== 1 || !current.access || !accessible(root, true)) return null
    const owner = inquiryRoot(root)
    // board는 공유 보드에서도 feature-repo가 root인 행만 반환한다.
    const source = board(root)
    const matches = source.items.filter((r) => r.id === itemId)
    const item = matches[0]
    if (source.partial || source.owner !== current.access.owner) return null
    const valid = matches.length === 1 && (item.status === "doing" || item.status === "wait") && typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt))
    const card = valid ? cardData(item) : null
    const prs = valid ? prNumbers(item.pr) : []
    return {
      source: owner,
      owner,
      mainOwner: owner,
      mains: current.runs,
      ownerAllowed: true,
      sourceAllowed: true,
      selection: selection(),
      subject: { kind: "item", id: itemId, created: valid ? String(item.createdAt) : "" },
      version: createHash("sha256")
        .update(JSON.stringify([current.access, item]))
        .digest("hex"),
      title: card?.title ?? "",
      status: card?.status === "doing" ? "진행 중" : "대기",
      step: card?.status === "doing" ? card.summary : undefined,
      reason: card?.status === "wait" ? card.summary : undefined,
      pr: prs.length === 1 ? prs[0] : undefined,
    }
  }
  const ticket = issueInquiryTicket(randomUUID(), resolve(), previous)
  if (!ticket) return null
  return {
    token: ticket.token,
    submit(input: unknown, retryNumber?: number) {
      if (inquiryToken(input) !== ticket.token) throw new Error("창에 발급한 확인 요청이 아닙니다.")
      const q = { input, ticket, fromRoot: root, root, resolve }
      // retryNumber는 명시적 재시도 사건에서만 서버가 기존 접수에 연결한다.
      if (retryNumber !== undefined) return deliverInquiry(q, retryNumber).record
      const saved = registerInquiry(q)
      return saved.kind === "created" ? deliverInquiry(q, saved.record.number).record : saved.record
    },
  }
}
