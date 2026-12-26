// 질문 전달 테스트(relay-*.spec.ts, handoff-pull.spec.ts)가 함께 쓰는 준비 도구다. 두 맥 인계 준비(handoff-world.ts)의 handedOver 위에
// 원격 인스턴스(B, 사람 없는 인스턴스)와 맥(A)의 `orch relay` 명령, worker 송신을 받는 가짜 orca 덧씌우기(send-orca-fake.ts), 기록 읽기를 더한다. 실제 원격 인스턴스나 다른 맥으로 보내지 않는다.
// 프로세스를 띄우지 않는다. 명령과 상주 루프의 틱은 handoff-world.ts 처럼 그 맥의 환경으로 이 프로세스에서 부른다.
import { fileURLToPath } from "node:url"
import { readApprovals } from "../../scripts/lib/board/approvals.ts"
import { relaySyncTick } from "../../scripts/lib/distribution/distribute.ts"
import { readRelays, type RelayRecord } from "../../scripts/lib/distribution/relay-records.ts"
import { asMac, boardCli, handedOver, rawBox, script, worldOf, type Mac, type World } from "./handoff-world.ts"
import { sendOrca, type Sent, type SendOrca } from "./send-orca-fake.ts"

export const RELAY = fileURLToPath(new URL("../../scripts/relay/orch-relay.ts", import.meta.url))
export const DECISION = "결정: 캐시 만료 시간\n배경: 오래 두면 낡은 값을 보인다\n선택지:\n- 1시간: 자주 새로 읽는다\n- 1일: 덜 읽는다\n권장: 1시간. 값이 자주 바뀐다"

export type RelayWorld = World & { wtB: string; worker: SendOrca }

// worker ctx_1 의 상태. ended 면 끝난 dispatch 이고, answerable 이 거짓이면 worker 의 질문에 답을 달 수 없다
export function workerState(w: RelayWorld, { ended = false, answerable = true } = {}): void {
  w.worker.set({ dispatches: { ctx_1: { status: ended ? "completed" : "dispatched", run: "run_b", handle: "term_ctx_1" } }, replyTo: answerable ? ["*"] : [], terminals: [] })
}

// A 가 B 로 넘기고 받기를 마친 상태. B 는 사람 없는 인스턴스이고 worker ctx_1 이 일한다.
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 하고, 그 함수가 부르는 Orca 명령은 덧씌우기가 먼저 받고 나머지는 우편함 가짜가 받는다
export async function relayWorld(): Promise<RelayWorld> {
  const w = await handedOver()
  const inner = w.orca.get(w.a.env.ORCA!)!
  const worker = sendOrca(w.root, null)
  w.orca.set(worker.orca, (argv, env) => worker.answer(argv) ?? inner(argv, env))
  for (const mac of [w.a, w.b]) mac.env.ORCA = worker.orca
  const world = Object.assign(w, { worker })
  workerState(world)
  return world
}

export const relay = (mac: Mac, ...args: string[]) => script(worldOf(mac), mac, RELAY, [...args, "--repo", mac.repo, "--board", mac.board])

export const ask = (w: RelayWorld, body = DECISION, ...extra: string[]) =>
  relay(w.b, "ask", "issue-7", "--kind", "decision", "--question", body, "--dispatch", "ctx_1", "--message", "q_1", "--run", "run_b", ...extra)

export const relays = (mac: Mac): RelayRecord[] => readRelays(mac.repo)
export const cards = (mac: Mac) => readApprovals(mac.repo).entries.filter((row) => row.id.startsWith("relay-"))
export const subjects = (w: World, prefix: string) => rawBox(w).messages.filter((m) => m.subject.startsWith(prefix))
// worker 에게 보낸 것. 새 메시지(send)와 질문에 단 답(reply)이다
export const sent = (w: RelayWorld): Sent[] => w.worker.sent()
export const board = (mac: Mac, ...args: string[]) => boardCli(mac, ...args)
export const MIN = 60_000

// 상주 루프의 질문 전달 틱(relaySyncTick)을 지금부터 minutes 분 뒤의 시각으로 한 번 돌린다. offline 이면 GitHub 에 닿지 않는 틱처럼 질문 전달 제목만 본다
export async function relayTick(
  mac: Mac,
  run: string,
  minutes: number,
  opts: { offline?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{ notices: Array<{ kind: string; text: string }>; log: string[] }> {
  const now = Date.now() + minutes * MIN
  const log: string[] = []
  const notices = await asMac(
    worldOf(mac),
    mac,
    () =>
      relaySyncTick(mac.repo, run, { now: () => now, offline: opts.offline === true }, (line) => {
        log.push(line)
      }),
    opts.env,
  )
  return JSON.parse(JSON.stringify({ notices, log }))
}

export const idOf = (out: string) => /^RELAY-SENT (\S+) /m.exec(out)?.[1] ?? ""
