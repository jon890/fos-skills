// 직접 건 머지 큐가 같은 저장소의 도는 큐를 만났을 때, 잠금을 기다리는 동안 그 큐에 PR 을 넘기는 쪽이다.
// 받는 쪽은 steps/join.ts, 넘김 파일의 형식은 steps/queue-join.schema.ts, 머지 조건은 steps/select.ts 의 overtakeJoins 가 소유한다. 여기서는 머지 조건을 정하지 않는다.
//
// 왜: 저장소의 큐 잠금은 하나라, 앞 큐의 PR 이 CI 를 기다리는 동안 따로 건 준비된 PR 이 모두 막혔다(docs/features/merge/merge-readiness/flow.md 의 「도는 큐에 PR 을 넘기는 이유」).
//
// 순서(steps/setup.ts 의 lockQueue 가 1초마다 부른다):
//   1. 큐는 잠금을 기다리기 전에 제 넘김 폴더에 소개 파일 queue.json 을 쓴다(형식은 steps/queue-join-host.schema.ts).
//      넘기는 쪽은 잠금을 쥔 프로세스와 pid, identity 가 같은 소개 파일을 찾는다. 없으면 merge-with-finish.ts 가 띄우지 않았거나 옛 버전의 큐라 넘기지 않는다
//   2. 넘길 수 있으면 지금 HEAD 를 적어 그 폴더에 넘김을 쓰고 `JOIN-WAIT` 를 낸다. 잠금도 함께 기다린다
//   3. 큐가 결과를 제 넘김 폴더의 reply.json 에 적으면
//        merged    `JOIN-MERGED` 를 내고 끝난다. 0 이고, after-merge 가 실패했으면 3 이다. after-queue 와 정리는 받은 큐가 한다
//        held      머지 전 명령을 낸 뒤에 멈췄다. `JOIN-HELD` 와 STOP(충돌은 CONFLICT)을 내고 1 로 끝난다. 제 큐로 돌렸을 때의 보류와 같다
//        declined, 다시 판정할 held   `JOIN-DECLINED` 를 내고 잠금을 기다렸다가 제 큐로 처리한다. 그 큐에는 다시 넘기지 않는다
//   4. 결과 없이 잠금 주인이 바뀌었으면 새 주인에 1 부터 다시 한다. 잠금을 잡았으면 늦게 적힌 결과를 한 번 더 보고 제 큐로 처리한다.
//      받은 큐가 머지한 뒤 결과를 적지 못하고 죽었어도, 제 큐는 PR 이 이미 MERGED 인 것을 보고 다시 머지하지 않는다
//
// 넘기지 않는 경우는 ownProblem(이 호출만 보고 안다)과 hostProblem(도는 큐와 비교한다)이 정한다.
// 이유를 `QUEUE-WAIT 도는 큐에 넘기지 않고 기다린다: <이유>` 로 내고 지금처럼 기다린다.

import { readFileSync, rmSync } from "node:fs"
import { basename, join } from "node:path"
import { namesIn } from "../../lib/fs.ts"
import { GhRateLimit, withGhRateLimitErrors } from "../../lib/github/gh.ts"
import { defaultThreadsCmd } from "../../lib/pr/merge-readiness.ts"
import { identity, sameIdentity } from "../../lib/process.ts"
import { queueLockOwner } from "../../lib/queue/queue-lock.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { joinable, joinFile, joinsClosed, queueRun, readJoin } from "./join.ts"
import { addsMigration } from "./migrations.ts"
import type { Options, StepContext, StepState } from "./model.ts"
import { Usage } from "./model.ts"
import { field, turn } from "./pr.ts"
import { parseJoinHost, type JoinHost } from "./queue-join-host.schema.ts"
import type { JoinEntry } from "./queue-join.schema.ts"
import { log, out } from "./runtime.ts"

const HOST_FILE = "queue.json"
const REPLY_FILE = "reply.json"

// 도는 큐와 달라도 넘길 수 있는 옵션. 나머지는 값이 하나라도 다르면 넘기지 않는다. 새 옵션은 여기 적기 전까지 비교 대상이다
//   PR 마다 주는 것: 넘긴 PR 의 것은 넘김(item, last, head)에 들거나 ownProblem 이 막고, 도는 큐의 것은 그 큐의 PR 에만 걸린다
//   기다리는 시간과 간격: 넘긴 PR 은 기다리지 않고 머지할 수 있을 때만 머지해 쓰이지 않는다. 받지 않으면 제 큐가 그대로 쓴다
//   repo, notMain, wait, maxWait: 같은 잠금이면 같은 저장소이고, 나머지는 머지 조건이 아니다. sweepArgs 는 아래 terms 가 Run 을 빼고 비교한다
const NOT_COMPARED = [
  "items",
  "chains",
  "lastOfTask",
  "readHeads",
  "allowLocal",
  "declinedBot",
  "checkTimeout",
  "missingTimeout",
  "pollMinSec",
  "pollMaxSec",
  "ciExpectedSec",
  "repo",
  "notMain",
  "wait",
  "maxWait",
  "sweepArgs",
] as const satisfies readonly (keyof Options)[]

type Terms = JoinHost["terms"]
type Host = { dir: string; pid: number; run: string; terms: Terms }

// 이 큐가 PR 을 판정하고 머지하고 정리하는 데 쓰는 설정
function termsOf(stepContext: StepContext, state: StepState): Terms {
  const { sweepArgs, threadsCmd, ...options } = state.o
  const compared: Terms = Object.fromEntries(Object.entries(options).filter(([name]) => !(NOT_COMPARED as readonly string[]).includes(name)))
  // Run 은 따로 비교하고 --not-main 은 부른 쪽마다 다른 이유 글이다
  const sweep: string[] = []
  for (let i = 0; i < sweepArgs.length; i++) {
    if (sweepArgs[i] === "--run" || sweepArgs[i] === "--not-main") i++
    else if (!sweepArgs[i].startsWith("--run=")) sweep.push(sweepArgs[i])
  }
  // 기본 명령의 경로에는 플러그인 버전이 들어 있어 기본값인지만 본다
  return { ...compared, sweep, threadsCmd: threadsCmd === defaultThreadsCmd(stepContext.here) ? "" : threadsCmd, hooks: [...state.hooks].sort(), allowNoChecks: state.allowNoChecks }
}

function termsDiffer(a: Terms, b: Terms): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => JSON.stringify(a[name]) !== JSON.stringify(b[name])).sort()
}

// 머리 주석의 1. 쓰지 못하면 뒤 큐가 이 큐에 넘기지 않고 기다릴 뿐이라 큐는 이어 간다
export function introduceQueue(stepContext: StepContext, state: StepState): void {
  if (!state.joinDir) return
  try {
    const own = identity(process.pid)
    if (!own) return
    const host: JoinHost = { pid: process.pid, identity: own, run: queueRun(state), terms: termsOf(stepContext, state) }
    writeFileAtomic(join(state.joinDir, HOST_FILE), `${JSON.stringify(host)}\n`)
  } catch (error) {
    process.stderr.write(`경고: 머지 큐의 소개 파일을 쓰지 못해 뒤에 건 큐가 PR 을 넘기지 못한다: ${(error as Error).message}\n`)
  }
}

function hostOf(state: StepState, owner: { pid: number; identity: string }): Host | null {
  const folders = stateFile(state.repoDir, "queue-join")
  for (const name of namesIn(folders)) {
    if (name === basename(state.joinDir)) continue
    try {
      const [dir, text] = folders.read((path) => [join(path, name), readFileSync(join(path, name, HOST_FILE), "utf8")])
      const host = parseJoinHost(JSON.parse(text))
      if (host && host.pid === owner.pid && sameIdentity(host.identity, owner.identity) && !joinsClosed(dir)) return { dir, pid: owner.pid, run: host.run, terms: host.terms }
    } catch {
      // 소개 파일이 없는 옛 큐이거나 그사이 끝난 큐다
    }
  }
  return null
}

// 이 호출만 보고 아는, 넘기지 않을 이유. 넘길 수 있으면 null 이다
export function ownProblem(state: StepState): string | null {
  const o = state.o
  if (o.items.length !== 1 || o.chains.length > 0) return "PR 을 여럿 주었거나 묶었다"
  if (o.items[0].includes(":")) return "머지 전 명령(PR:명령)은 이 호출의 환경에서 돌아야 한다"
  const given = [
    ["--allow-local", o.allowLocal.length > 0],
    ["--declined-bot", o.declinedBot.length > 0],
    ["--review-cap-ack", o.reviewCapAck !== undefined],
    ["--allow-fail", o.allowFail.length > 0],
  ].flatMap(([name, used]) => (used ? [name] : []))
  if (given.length > 0) return `${given.join(", ")} 는 도는 큐에 전할 수 없다`
  if (!state.joinDir) return "merge-with-finish 가 띄운 큐가 아니다"
  if (!queueRun(state)) return "이 큐의 Run 을 모른다"
  return joinable(state) ? null : "--stop-on-hold 나 --up-to-date-when always, risky 인 큐는 앞지르지 않는다"
}

function hostProblem(stepContext: StepContext, state: StepState, host: Host): string | null {
  if (host.run !== queueRun(state)) return `도는 큐의 Run(${host.run || "없음"}) 이 이 큐의 Run(${queueRun(state)}) 과 다르다`
  const differ = termsDiffer(host.terms, termsOf(stepContext, state))
  return differ.length > 0 ? `도는 큐와 설정이 다르다(${differ.join(", ")})` : null
}

type Offer = { owner: string; host: Host; at: string }

export class Handover {
  private readonly stepContext: StepContext
  private readonly state: StepState
  private readonly n: string
  private readonly own: string | null
  // 이미 넘겼거나 넘기지 않기로 한 잠금 주인. 한 큐에는 한 번만 넘긴다
  private readonly seen = new Set<string>()
  private offer: Offer | null = null

  constructor(stepContext: StepContext, state: StepState) {
    this.stepContext = stepContext
    this.state = state
    this.n = state.o.items[0].split(":")[0]
    this.own = ownProblem(state)
  }

  // 잠금을 잡지 못했을 때마다 부른다. 도는 큐가 이 PR 을 끝냈으면 그 결과다
  async step(): Promise<JoinEntry | null> {
    const settled = this.settled()
    if (settled) return settled
    const lock = queueLockOwner(stateFile(this.state.repoDir, "merge-queue.lock"))
    // 그사이 풀렸다. 다음 바퀴가 잠금을 다시 잡아 본다
    if (!lock) return null
    const owner = lock.held
    if (this.offer && this.offer.owner !== owner) this.lost()
    if (this.offer || this.seen.has(owner)) return null
    this.seen.add(owner)
    if (this.own) {
      // 이 호출의 이유는 주인이 바뀌어도 같다. 한 번만 알린다
      if (this.seen.size === 1) this.refuse(this.own)
      return null
    }
    const host = lock.identity === null ? null : hostOf(this.state, { pid: lock.pid, identity: lock.identity })
    const problem = host ? hostProblem(this.stepContext, this.state, host) : "잠금을 쥔 큐가 넘김을 받는 큐인지 알 수 없다"
    if (host && problem === null) await this.write(host, owner)
    else this.refuse(problem ?? "")
    return null
  }

  // 잠금을 잡은 뒤 부른다. 앞 큐가 끝나기 직전에 적은 결과면 그것이고, 아니면 제 큐로 처리한다
  last(): JoinEntry | null {
    const settled = this.settled()
    if (!settled && this.offer) this.lost()
    return settled
  }

  private refuse(why: string): void {
    log(`QUEUE-WAIT 도는 큐에 넘기지 않고 기다린다: ${why}`)
  }

  private lost(): void {
    out(`JOIN-DECLINED ${this.n} 도는 큐(pid ${this.offer?.host.pid})가 결과 없이 끝났다. 제 큐로 처리한다`)
    this.offer = null
  }

  private reply(): string {
    return join(this.state.joinDir, REPLY_FILE)
  }

  private async write(host: Host, owner: string): Promise<void> {
    const { state, n } = this
    let head: string
    try {
      // HEAD 를 먼저 읽는다. 파일을 읽는 사이 push 되면 도는 큐가 HEAD 가 다르다고 받지 않는다
      head = await field(this.stepContext, state, n, "headRefOid", ".headRefOid")
      if (!head) return this.refuse("PR 의 HEAD 를 읽지 못했다")
      // 잠금 주인이 바뀌어 다시 넘기는 사이 올라온 커밋을 도는 큐가 머지하지 않게 한다. 제 큐가 차례에 새 커밋을 확인한다
      const read = state.readHeads.get(n)
      if (state.unreadableHeads.has(n)) return this.refuse("큐를 걸 때 HEAD 를 읽지 못했다")
      if (read !== undefined && read !== head) return this.refuse(`처음 확인한 HEAD(${read.slice(0, 8)}) 가 ${head.slice(0, 8)} 로 바뀌었다`)
      state.readHeads.set(n, head)
      if (withGhRateLimitErrors(() => addsMigration(state))) return this.refuse("마이그레이션을 더하는 PR 이다")
    } catch (error) {
      if (!(error instanceof Usage || error instanceof GhRateLimit)) throw error
      return this.refuse(`PR 을 읽지 못했다(${error.message})`)
    }
    const at = new Date().toISOString()
    // 앞서 넘긴 큐가 마친 머지 전 명령이다. 새 큐도 같은 HEAD 에 다시 내지 않는다
    const ran = state.commandsDone.get(n)
    const entry: JoinEntry = {
      pr: Number(n),
      item: n,
      head,
      run: host.run,
      last: state.o.lastOfTask.includes(n),
      pid: process.pid,
      at,
      status: "pending",
      reply: this.reply(),
      ...(ran ? { ran } : {}),
    }
    try {
      rmSync(this.reply(), { force: true })
      // 폴더를 만들지 않는다. 없으면 그사이 끝난 큐다
      writeFileAtomic(joinFile(host.dir, n), `${JSON.stringify(entry)}\n`)
    } catch (error) {
      return this.refuse(`넘김을 쓰지 못했다(${(error as Error).message})`)
    }
    this.offer = { owner, host, at }
    out(`JOIN-WAIT ${n} pid ${host.pid} 도는 큐에 넘겼다. 그 큐가 CI 를 기다리는 동안 먼저 머지할 수 있는지 본다`)
  }

  // 도는 큐가 적은 결과. 받지 않았으면 알리고 null 을 내 잠금을 기다리게 한다
  private settled(): JoinEntry | null {
    if (!this.offer) return null
    const entry = readJoin(this.reply())
    if (!entry || entry.pr !== Number(this.n) || entry.at !== this.offer.at || entry.status === "pending") return null
    if (entry.status === "merged" || (entry.status === "held" && !entry.retry)) return entry
    if (entry.ran) this.state.commandsDone.set(this.n, entry.ran)
    out(`JOIN-DECLINED ${this.n} ${entry.reason ?? "도는 큐가 받지 않았다"}. 잠금을 기다렸다가 제 큐로 처리한다`)
    this.offer = null
    return null
  }
}

// 도는 큐가 끝낸 PR 의 결과를 이 큐의 결과로 내고 종료 코드를 정한다(머리 주석의 3)
export function finishJoined(stepContext: StepContext, state: StepState, entry: JoinEntry): number {
  const n = String(entry.pr)
  if (entry.status === "merged") {
    out(`JOIN-MERGED ${n} 도는 큐가 차례 PR 보다 먼저 머지했다`)
    if (entry.notifyFailed) out("HOOK-FAIL after-merge 도는 큐의 출력에 이유가 있다")
    out("QUEUE-DONE")
    return entry.notifyFailed ? 3 : 0
  }
  const reason = entry.reason ?? `${n} 도는 큐가 머지 확인에서 멈췄다`
  out(`JOIN-HELD ${n} 도는 큐가 머지 확인에서 멈췄다`)
  out(`${entry.conflict ? "CONFLICT" : "STOP"} ${reason}`)
  if (entry.conflict) {
    state.conflicted.push(n)
    out(`QUEUE-CONFLICT ${n}`)
  }
  state.held.push(n)
  state.heldReasons.push({ pr: entry.pr, reason })
  out(`QUEUE-HELD ${n}`)
  // 받은 큐의 차례 기록에는 이 보류가 없다. 이 큐의 기록에 남겨 상주 루프가 지금처럼 QUEUE-DROPPED 로 알리게 한다
  turn(stepContext, state, TURN_PHASES.end, null)
  return 1
}
