import { randomUUID } from "node:crypto"
import type { Decision, PressResult, Proof } from "../../../../../../modules/work-board/panel.ts"
import type { runtimeRepos, RuntimeTarget } from "../runtime-repos.ts"

type Execute = (target: RuntimeTarget, input: Decision, at: number, first?: number) => Promise<PressResult>
const refused = { ok: false, reason: "창에서 다시 눌러 주세요" }

// 개발 도구에서도 패널 이름은 지정할 수 있다. 확인값은 요청 응답에 넣지 않고 해당 창으로만 보낸다.
export function panelApprovals(repos: ReturnType<typeof runtimeRepos>, post: (panel: string, proof: Proof) => void, execute: Execute, clock = () => performance.now()) {
  const tickets = new Map<string, { token: string; body: string; at: number }>()
  const seen = new Set<string>()
  const pending = new Map<string, { card: string; click: string; at: number }>()
  function prepare(panel: string, input: Decision) {
    const body = JSON.stringify(input)
    if (
      !input ||
      Buffer.byteLength(body) > 64000 ||
      Object.keys(input).length !== 7 ||
      !input.repo ||
      Object.keys(input.repo).length !== 2 ||
      typeof input.repo.key !== "string" ||
      typeof input.repo.version !== "string" ||
      typeof input.id !== "string" ||
      !Number.isSafeInteger(input.version) ||
      typeof input.click !== "string" ||
      !input.click.trim() ||
      !(input.first === null || typeof input.first === "string") ||
      !["approve", "revise", "decline"].includes(input.action) ||
      !(input.note === null || (typeof input.note === "string" && !input.note.includes("\0")))
    )
      return false
    const token = randomUUID()
    tickets.set(panel, { token, body, at: clock() })
    post(panel, { click: input.click, token })
    return true
  }

  async function press(panel: string, proof: Proof): Promise<PressResult> {
    const ticket = tickets.get(panel)
    if (!ticket || ticket.token !== proof?.token) return refused
    tickets.delete(panel)
    const input: Decision = JSON.parse(ticket.body)
    const at = ticket.at
    if (clock() - at >= 10000 || proof.click !== input.click) return refused
    const identity = JSON.stringify([panel, input.click])
    if (seen.has(identity)) return refused
    seen.add(identity)
    const card = JSON.stringify([input.repo.key, input.repo.version, input.id, input.version])
    const prior = pending.get(panel)
    pending.delete(panel)
    const first = prior && prior.card === card && prior.click === input.first && input.click !== prior.click ? prior.at : undefined
    const found = await repos.resolve(input.repo)
    if (!found.ok) return { ok: false, reason: "저장소와 권한을 다시 확인해 주세요" }
    const result = await execute(found.target, input, at, first)
    if (result.confirm) pending.set(panel, { card, click: input.click, at })
    return result
  }
  return { prepare, press }
}
