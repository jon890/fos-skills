import { isInquiry } from "../coordinator/inquiry-delivery.ts"
import { accessSync, constants, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import type { SelectionError, Submission } from "../../../../../modules/work-board/selection.ts"
import { checked, Denied } from "../../dashboard/board-data/plan.ts"
import { ensureMain } from "../coordinator/open-main.ts"
import type { Agent } from "../coordinator/main-open.schema.ts"
import { panelRequests, readDelivery, registerDelivery, requestsDir, retryDelivery, type RequestRecord } from "../coordinator/requests.ts"
import { orchDir } from "../paths.ts"
import { runtimeSource } from "./runtime-source.ts"
import type { runtimeRepos } from "./runtime-repos.ts"

type Repos = ReturnType<typeof runtimeRepos>
type Ref = Pick<Submission, "key" | "version">
type Open = (input: Parameters<typeof ensureMain>[0]) => ReturnType<typeof ensureMain> | Promise<ReturnType<typeof ensureMain>>
type Failure = { ok: false; kind: SelectionError | "invalid" | "conflict" | "consent" | "declined" | "agent" | "openFailed" }
type Result = Failure | { ok: true; receipt: ReturnType<typeof receipt> }

function receipt(r: RequestRecord) {
  return {
    id: r.delivery_id!,
    request: r.id,
    title: r.title,
    item: r.board.to,
    state: r.state,
    reason: r.reason,
    result: r.result ?? null,
    version: r.response_version,
    delivery: r.delivery_state === "delivered" ? "delivered" : r.panel_notice,
  }
}

// 조회 스레드와 달리 호출자 환경에 다른 저장소의 ORCH_DIR이 남아 있을 수 있다.
export function accessible(root: string, write: boolean) {
  try {
    const home = orchDir(root)
    if (home !== orchDir(root, "")) return false
    checked(root, home, true)
    return requestsDir(root).read((dir) => {
      const exists = checked(root, dir, true)
      if (exists) for (const file of readdirSync(dir)) if (/^(?:R\d+|seq|closed)\.json$/.test(file)) checked(root, join(dir, file))
      if (write) {
        let parent = dir
        while (parent !== root && !checked(root, parent, true)) parent = dirname(parent)
        accessSync(parent, constants.W_OK | constants.X_OK)
      }
      return true
    })
  } catch {
    return false
  }
}

export function requestHistory(root: string) {
  if (!accessible(root, false)) throw new Denied()
  return panelRequests(root).map(receipt)
}

// 이미 접수된 원래 번호만 사용한다. 불명확한 발송은 잠금 안에서 수신 여부만 대조한다.
export function retryPanel(root: string, id: string, main: string | undefined) {
  if (!main || !accessible(root, true)) return false
  const prior = readDelivery(root, { repo: root, run: null, id })
  if (!prior?.panel_notice || isInquiry(prior) || prior.to_run !== main) return false
  return !!retryDelivery(root, prior.number, main).record
}

// 호스트가 창마다 하나를 두고, 동의 버튼에는 전송 번호만 연결한다.
export function runtimeRequests(repos: Repos, open: Open = ensureMain, inspect: () => ReturnType<typeof runtimeSource> = runtimeSource) {
  const waiting = new Map<string, Submission>()
  const active = new Map<string, { input: Submission; result: Promise<Result> }>()

  async function history(ref: Ref) {
    return repos.query(ref, async ({ root }) => requestHistory(root))
  }

  async function register(input: Submission, approved: boolean, agent?: Agent): Promise<Result> {
    const { id, body } = input
    // 열기 뒤에는 메인 목록과 버전이 달라진다. 같은 키의 접수증만 최신 권한으로 읽는다.
    const found = await repos.resolve(input, undefined, "receipt")
    if (!found.ok) return found
    const { root, scope, runs } = found.target
    if (!accessible(root, false)) return { ok: false, kind: "denied" }
    const prior = readDelivery(root, { repo: root, run: null, id })
    if (prior) return prior.panel_notice && prior.body === body ? { ok: true, receipt: receipt(prior) } : { ok: false, kind: "conflict" }
    if (!found.sameVersion) return { ok: false, kind: "changed" }
    if (!accessible(root, true)) return { ok: false, kind: "denied" }
    const title = Array.from(body.trim().split(/\r?\n/, 1)[0]).slice(0, 80).join("")
    // 잠금을 기다리면서 대상이나 권한이 바뀌면 열기와 번호 할당 직전에 멈춘다.
    function current(expected?: string) {
      const read = inspect()
      const row = read.ok ? read.repos.find((r) => r.root === root) : undefined
      return !!row && JSON.stringify(row.access) === scope && row.runs[0] === expected && accessible(root, true)
    }
    let main = runs[0]
    if (!main) {
      if (!approved) {
        waiting.set(id, input)
        return { ok: false, kind: "consent" }
      }
      const opened = await open({
        repo: root,
        fromRepo: root,
        title,
        kind: "요청",
        args: [],
        localOnly: true,
        beforeLaunch: () => current(),
        options: { "open-main": "보드에서 열기 허락", agent },
        out: () => {},
      })
      if (!("main" in opened)) {
        if (opened.code === 2 && !agent) {
          waiting.set(id, input)
          return { ok: false, kind: "agent" }
        }
        // 탭이 열렸는지 불분명해도 여기서 끝나면 요청 등록은 시작하지 않았다.
        return { ok: false, kind: "openFailed" }
      }
      if (opened.via) return { ok: false, kind: "changed" }
      main = opened.main.run
      const ready = await repos.resolve(input, undefined, { scope, run: main })
      if (!ready.ok) return ready
      if (!accessible(root, true)) return { ok: false, kind: "denied" }
    }
    const saved = registerDelivery({ repo: root, from: { repo: root, run: null, terminal: null }, title, body, deliveryId: id, panel: true }, () => {
      if (!current(main)) throw new Error("요청 대상이 바뀌었습니다")
      return main
    })
    if (saved.kind === "conflict" || !saved.record.panel_notice) return { ok: false, kind: "conflict" }
    const record = saved.kind === "created" ? retryDelivery(root, saved.record.number, main).record : saved.record
    return record ? { ok: true, receipt: receipt(record) } : { ok: false, kind: "unavailable" }
  }

  function start(input: Submission, approved: boolean, agent?: Agent) {
    const result = register(input, approved, agent)
      .catch((): Failure => ({ ok: false, kind: "unavailable" }))
      .finally(() => active.delete(input.id))
    active.set(input.id, { input, result })
    return result
  }

  async function send(value: Submission): Promise<Result> {
    if (!value || Object.keys(value).length !== 4) return { ok: false, kind: "invalid" }
    const { key, version, id, body } = value
    if (
      typeof key !== "string" ||
      typeof version !== "string" ||
      typeof body !== "string" ||
      !body.trim() ||
      typeof id !== "string" ||
      !id.startsWith(`panel-${key}-`) ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id.slice(`panel-${key}-`.length))
    )
      return { ok: false, kind: "invalid" }
    const running = active.get(id)
    const previous = running?.input ?? waiting.get(id)
    if (previous) {
      if (previous.body !== body || previous.key !== key || previous.version !== version) return { ok: false, kind: "conflict" }
      return running?.result ?? { ok: false, kind: "consent" }
    }
    return start({ key, version, id, body }, false)
  }

  async function decide(id: string, allow: boolean, agent?: Agent): Promise<Result> {
    if (typeof allow !== "boolean" || (agent !== undefined && agent !== "codex" && agent !== "claude")) return { ok: false, kind: "invalid" }
    const input = waiting.get(id)
    if (!input) return active.get(id)?.result ?? { ok: false, kind: "missing" }
    waiting.delete(id)
    if (!allow) return { ok: false, kind: "declined" }
    return start(input, true, agent)
  }

  return { send, decide, history }
}
