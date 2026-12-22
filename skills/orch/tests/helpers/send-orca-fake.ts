// worker 에게 보내는 일(worker/send-to-worker.ts 의 sendToWorker)을 부르는 코드의 테스트가 쓰는 가짜 orca 덧씌우기.
// 예전에는 SEND_TO_WORKER 환경 변수로 send-to-worker 를 통째로 가짜 스크립트로 바꿨다. 지금은 진짜 함수가 같은 프로세스에서 돌므로
// 그 함수가 부르는 Orca 명령만 이 덧씌우기가 받는다. 테스트가 원래 쓰던 가짜 orca(inner)는 나머지 명령을 그대로 받는다.
//
// 상태 파일(state.json)에 적은 dispatch 에 대해서만 아래 명령을 받는다. 나머지는 inner 로 넘긴다.
//     orchestration worker-show --dispatch <d>       상태, Run, 워크트리, 터미널을 낸다
//     orchestration send --to dispatch:<d>           받은 것을 sent.jsonl 에 적고 receipt(없으면 메시지 id)를 낸다. sendFail 이면 거절한다
//     orchestration reply --id <질문>                 replyTo 에 든 질문만 받는다('*' 는 모두). 적고 메시지 id 를 낸다
//     orchestration inbox --terminal dispatch:<d>    그 dispatch 의 답 메일함. 비어 있다
//     orchestration run-current                      currentRun 을 적었을 때만 받는다
//     terminal list                                   terminals 를 적었을 때만 받는다
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withoutFollowUpTurn } from "../../scripts/core/follow-up-turn.ts"
import type { Runner } from "../../scripts/lib/proc.ts"

// show 가 false 면 worker-show 는 inner 가 받는다(테스트가 따로 정한 응답을 쓸 때). receipt 는 send 의 응답 result 다
export type FakeDispatch = { status?: string; run?: string; worktree?: string; handle?: string; agent?: string; sendFail?: boolean; show?: boolean; receipt?: unknown }
export type SendState = { dispatches: Record<string, FakeDispatch>; replyTo?: string[]; currentRun?: string | null; terminals?: string[] }
export type Sent = { kind: "send" | "reply"; to: string; subject: string | null; body: string; run: string | null; from: string | null; id: string | null }

const script = (state: string, log: string, inner: string | null) => `#!${process.execPath}
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const raw = process.argv.slice(2)
const args = raw.filter((a) => a !== '--json' && a !== '--full')
const state = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'))
const opt = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : null }
const is = (a, b) => args[0] === a && args[1] === b
const print = (body, code = 0) => { fs.writeSync(1, JSON.stringify(body) + '\\n'); process.exit(code) }
const record = (kind, to) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, to, subject: opt('--subject'), body: opt('--body'), run: opt('--run'), from: opt('--from'), id: opt('--id') }) + '\\n')
const dispatchOf = (to) => to && to.startsWith('dispatch:') && state.dispatches[to.slice(9)] ? to.slice(9) : null
if (is('orchestration', 'worker-show') && state.dispatches[opt('--dispatch')] && state.dispatches[opt('--dispatch')].show !== false) {
  const id = opt('--dispatch')
  const d = state.dispatches[id]
  print({ ok: true, result: {
    dispatch: { id, status: d.status, runId: d.run || '', assigneeHandle: d.handle || '' },
    worker: { worktreeId: d.worktree ? 'repo::' + d.worktree : '', agentTerminalHandle: d.handle || '', startOptions: { agent: d.agent || 'claude' } },
    terminalResource: {},
  } })
}
if (is('orchestration', 'send') && dispatchOf(opt('--to'))) {
  const d = state.dispatches[dispatchOf(opt('--to'))]
  if (d.sendFail) print({ ok: false, error: { code: 'send_failed', message: 'fake send failed' } }, 1)
  record('send', opt('--to'))
  print({ ok: true, result: d.receipt || { message: { id: 'msg_sent' } } })
}
if (is('orchestration', 'reply') && (state.replyTo || []).some((id) => id === '*' || id === opt('--id'))) {
  record('reply', opt('--id'))
  print({ ok: true, result: { message: { id: 'msg_reply' } } })
}
if (is('orchestration', 'inbox') && dispatchOf(opt('--terminal'))) print({ ok: true, result: { messages: [] } })
if (is('orchestration', 'run-current') && 'currentRun' in state) print({ ok: true, result: { runId: state.currentRun } })
if (is('terminal', 'list') && Array.isArray(state.terminals)) {
  print({ ok: true, result: { terminals: state.terminals.map((handle) => ({ handle, connected: true })) } })
}
${
  inner
    ? `const inner = ${JSON.stringify(inner)}
// inner 가 CommonJS 로 쓴 node 스크립트면 node 를 한 번 더 띄우지 않고 이 프로세스에서 돌린다. 테스트마다 Orca 호출이 수백 번이라 시간이 두 배가 된다
const source = fs.readFileSync(inner, 'utf8')
if (/^#!.*\\bnode\\b/.test(source) && !/^import /m.test(source)) {
  process.argv = [process.argv[0], inner, ...raw]
  require(inner)
} else {
  const done = spawnSync(inner, raw, { stdio: 'inherit' })
  process.exit(done.status ?? 1)
}`
    : `print({ ok: false, error: { code: 'unknown', message: 'fake orca: ' + args.join(' ') } }, 1)`
}
`

export type SendOrca = {
  // ORCA 로 줄 실행 파일
  orca: string
  // 같은 뜻을 이 프로세스에서 답한다. 덧씌우기가 받지 않는 명령이면 null 이다(inner 로 넘길 자리). 프로세스를 띄우지 않는 테스트가 쓴다
  answer(argv: string[]): { code: number; stdout: string; stderr: string; timedOut: false } | null
  // 상태를 바꾼다. dispatches 는 통째로 바뀐다
  set(state: SendState): void
  // 받은 send 와 reply
  sent(): Sent[]
}

// dir 에 덧씌우기 orca 를 만든다. inner 는 테스트가 원래 쓰던 가짜 orca 경로다
export function sendOrca(dir: string, inner: string | null, state: SendState = { dispatches: {} }): SendOrca {
  const file = join(dir, "send-orca-state.json")
  const log = join(dir, "send-orca-sent.jsonl")
  const orca = join(dir, "send-orca")
  writeFileSync(orca, script(file, log, inner))
  chmodSync(orca, 0o755)
  const set = (next: SendState) => writeFileSync(file, JSON.stringify(next))
  set(state)
  return {
    orca,
    answer: (argv) => answer(JSON.parse(readFileSync(file, "utf8")) as SendState, argv, (line) => appendFileSync(log, JSON.stringify(line) + "\n")),
    set,
    sent: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Sent)
        : [],
  }
}

// 보낸 본문은 send-to-worker 가 끝에 후속 턴 세 줄을 붙인다. 테스트는 앞의 본문만 본다
export function bodyOf(sent: Sent): string {
  return withoutFollowUpTurn(sent.body)
}

// 위 script 와 같은 뜻의 함수. 둘을 함께 고친다
function answer(state: SendState, raw: string[], record: (sent: Sent) => void): { code: number; stdout: string; stderr: string; timedOut: false } | null {
  const args = raw.filter((a) => a !== "--json" && a !== "--full")
  const opt = (name: string) => {
    const at = args.indexOf(name)
    return at >= 0 ? args[at + 1] : null
  }
  const is = (a: string, b: string) => args[0] === a && args[1] === b
  const print = (body: unknown, code = 0) => ({ code, stdout: JSON.stringify(body) + "\n", stderr: "", timedOut: false as const })
  const sent = (kind: Sent["kind"], to: string | null) => record({ kind, to: to ?? "", subject: opt("--subject"), body: opt("--body") ?? "", run: opt("--run"), from: opt("--from"), id: opt("--id") })
  const dispatchOf = (to: string | null) => (to && to.startsWith("dispatch:") && state.dispatches[to.slice(9)] ? to.slice(9) : null)
  const shown = opt("--dispatch")
  if (is("orchestration", "worker-show") && shown && state.dispatches[shown] && state.dispatches[shown].show !== false) {
    const d = state.dispatches[shown]
    return print({
      ok: true,
      result: {
        dispatch: { id: shown, status: d.status, runId: d.run || "", assigneeHandle: d.handle || "" },
        worker: { worktreeId: d.worktree ? "repo::" + d.worktree : "", agentTerminalHandle: d.handle || "", startOptions: { agent: d.agent || "claude" } },
        terminalResource: {},
      },
    })
  }
  const target = dispatchOf(opt("--to"))
  if (is("orchestration", "send") && target) {
    const d = state.dispatches[target]
    if (d.sendFail) return print({ ok: false, error: { code: "send_failed", message: "fake send failed" } }, 1)
    sent("send", opt("--to"))
    return print({ ok: true, result: d.receipt || { message: { id: "msg_sent" } } })
  }
  if (is("orchestration", "reply") && (state.replyTo || []).some((id) => id === "*" || id === opt("--id"))) {
    sent("reply", opt("--id"))
    return print({ ok: true, result: { message: { id: "msg_reply" } } })
  }
  if (is("orchestration", "inbox") && dispatchOf(opt("--terminal"))) return print({ ok: true, result: { messages: [] } })
  if (is("orchestration", "run-current") && "currentRun" in state) return print({ ok: true, result: { runId: state.currentRun } })
  if (is("terminal", "list") && Array.isArray(state.terminals)) return print({ ok: true, result: { terminals: state.terminals.map((handle) => ({ handle, connected: true })) } })
  return null
}

// sendOrca 와 같은 뜻의 덧씌우기를 파일 없이 run 가짜로 준다(lib/proc.ts 의 withRun 에 넣는다). 판단은 위 answer 가 한다.
// argv[0] 이 ORCA(없으면 orca)인 명령 가운데 덧씌우기가 받는 것만 답하고, 나머지는 inner 로 넘긴다
export type SendOrcaRun = {
  runner(inner: Runner): Runner
  set(state: SendState): void
  sent(): Sent[]
}

export function sendOrcaRun(state: SendState = { dispatches: {} }): SendOrcaRun {
  let current = state
  const log: Sent[] = []
  const runner =
    (inner: Runner): Runner =>
    (argv, opts) => {
      if (argv[0] !== (process.env.ORCA || "orca")) return inner(argv, opts)
      return answer(current, argv.slice(1), (line) => log.push(line)) ?? inner(argv, opts)
    }
  return {
    runner,
    set: (next) => {
      current = next
    },
    sent: () => log.slice(),
  }
}
