// 큐가 처음 확인한 HEAD 뒤에 worker 나 사람이 올린 커밋은 아무도 읽지 않은 것이라 머지하지 않는다.
// 큐는 PR 마다 처음 확인한 HEAD(state.readHeads)를 기억한다. 기준 브랜치 합치기만 더해졌을 때 그 값을 새 HEAD 로 옮긴다(state.followHead).
// PR 을 다시 읽는 모든 길(정리 전 재판정, 앞지르기에서 돌아온 차례, 한도 재개, 기준 브랜치 이름 변경)이 startPr 에서 checkReadHead 를 지난다.

import { fetchPrHead } from "../../lib/pr/conflicts.ts"
import { oneLine } from "../../lib/output.ts"
import { run } from "../../lib/proc.ts"
import { clearUnreadHolds, readUnreadHolds, recordUnreadHold } from "../../lib/queue/unread-hold.ts"
import type { UnreadHold } from "../../lib/queue/unread-hold.schema.ts"
import type { StepContext, StepState } from "./model.ts"
import { HeadChanged, UnreadCommits } from "./model.ts"
import { addedKind, field } from "./pr.ts"
import type { GatePr } from "./pr.ts"
import { git, out } from "./runtime.ts"

// 보류 글에 제목까지 적는 커밋의 수와 제목 길이
const LISTED = 5
const TITLE_MAX = 80
// 큐를 걸 때 HEAD 를 읽는 시간의 상한
const HEADS_MS = 30_000
const LS_REMOTE_TRIES = 2

type Head = Pick<GatePr, "headRefOid" | "headRefName" | "baseRefName">

const headOf = (state: StepState, head: string): GatePr => ({ state: "OPEN", mergeable: "", headRefOid: head, headRefName: state.p.branch, baseRefName: state.p.base })

// 큐를 건 뒤 차례가 오기 전에 올라온 커밋도 알아채게, 잠금을 기다리기 전에 모든 PR 의 HEAD 를 적는다.
// 부른 쪽이 준 HEAD(--read-head)가 먼저다. 나머지는 GitHub API 조회를 늘리지 않게 git 호출 한 번으로 읽고, 실패하면 한 번 더 읽는다.
// 읽지 못한 PR 이 있으면 그 번호와 이유를 돌려준다. 부르는 쪽이 lookupHeads 로 읽는다
export function noteQueuedHeads(state: StepState): { prs: string[]; failure: string } | null {
  for (const { pr, head } of state.o.readHeads) state.readHeads.set(pr, head)
  const missing = () => [...new Set(state.o.items.map((item) => item.split(":")[0]))].filter((n) => !state.readHeads.has(n))
  let failure = ""
  for (let attempt = 1; attempt <= LS_REMOTE_TRIES && missing().length > 0; attempt++) {
    const refs = new Map(missing().map((n) => [`refs/pull/${n}/head`, n]))
    const done = run(["git", "ls-remote", "origin", ...refs.keys()], { timeoutMs: HEADS_MS })
    failure = done.code === 0 ? "원격에 PR 의 ref 가 없다" : `git ls-remote 종료 코드 ${done.code} ${oneLine(done.stderr)}`.trim()
    if (done.code !== 0) continue
    for (const line of done.stdout.split("\n")) {
      const [head, ref] = line.split("\t")
      const n = refs.get(ref ?? "")
      if (n !== undefined && head) state.readHeads.set(n, head)
    }
    break
  }
  const prs = missing()
  return prs.length > 0 ? { prs, failure } : null
}

// git 으로 읽지 못한 PR 의 HEAD 를 GitHub 에서 읽는다. 둘 다 실패한 PR 은 차례에 보류한다.
// 차례에 읽은 HEAD 를 처음 확인한 것으로 치면 기다리는 동안 올라온 커밋을 놓친다
export async function lookupHeads(stepContext: StepContext, state: StepState, { prs, failure }: { prs: string[]; failure: string }): Promise<void> {
  for (const n of prs) {
    let head = ""
    let why = "PR 조회 실패"
    try {
      head = await field(stepContext, state, n, "headRefOid", ".headRefOid")
    } catch (e) {
      why = `PR 조회 실패: ${oneLine((e as Error)?.message ?? String(e))}`
    }
    if (head) state.readHeads.set(n, head)
    else state.unreadableHeads.set(n, `${failure}, ${why}`)
  }
}

// from 뒤에 PR 브랜치 줄(첫째 부모)에 더해진 커밋의 짧은 번호와 제목. 기준 브랜치에서 들어온 커밋은 세지 않는다.
// 비었으면 앞 커밋으로 되돌린 push 라 읽지 않은 커밋이 없다. 읽지 못했으면 null 이다
function addedCommits(state: StepState, from: string, to: Head): string[] | null {
  const p = state.p
  fetchPrHead(state.repoDir, { number: Number(p.n), headRefName: to.headRefName, headRefOid: to.headRefOid, isCrossRepository: p.cross })
  const done = git("log", "--first-parent", "--format=%h %s", `${from}..${to.headRefOid}`)
  return done.code === 0 ? done.stdout.split("\n").filter(Boolean) : null
}

function addedText(rows: string[] | null): string {
  if (rows === null) return "더해진 커밋을 읽지 못했다"
  if (rows.length === 0) return "앞 커밋으로 되돌린 push 다"
  // 제목에 든 `다음: ` 을 할 일 표시로 읽지 않게 칸을 없앤다(lib/help/next.ts)
  const shown = rows.slice(0, LISTED).map((row) => oneLine(row).slice(0, TITLE_MAX).replaceAll("다음: ", "다음:"))
  return `더해진 커밋 ${rows.length}개: ${shown.join(", ")}${rows.length > LISTED ? ` 외 ${rows.length - LISTED}개` : ""}`
}

// from 뒤에 더해진 커밋 가운데 합치기가 아닌 것이 있는가. 있으면 기준 브랜치를 받지 못했어도 읽지 않은 커밋이 있는 것이 분명하다
function hasOwnCommit(from: string, to: string): boolean {
  const done = git("log", "--first-parent", "--format=%P", `${from}..${to}`)
  return done.code === 0 && done.stdout.split("\n").some((parents) => /^\S+$/.test(parents))
}

const moved = (from: string, to: Head) => `HEAD 가 바뀌었다 checked=${from.slice(0, 8)} now=${to.headRefOid.slice(0, 8)}`

// 원격을 받지 못해 새 커밋을 확인하지 못한 PR 의 보류. 정리 전에 다시 판정한다
export class Unconfirmed extends HeadChanged {}

// 확인하지 못한 PR 에 이 큐가 적은 임시 기록. 지울 때 제가 적은 것인지 가린다
const temporary = new WeakMap<StepState, Map<string, UnreadHold>>()

const sameHold = (a: UnreadHold | undefined, b: UnreadHold | undefined) => a !== undefined && b !== undefined && a.checked === b.checked && a.head === b.head && a.at === b.at

// 확인하지 못한 순간에 바로 적는다. 다시 판정하기 전에 큐가 끝나도 상주 루프가 읽지 않은 커밋을 앞 커밋의 리뷰로 걸지 않는다.
// head 에는 새 HEAD 가 아니라 읽은 HEAD 를 적는다. 원격이 돌아오면 루프가 그 위에 기준 브랜치만 합쳤는지 스스로 확인해 보통 리뷰 규칙으로 판정한다(lib/queue/unread-hold.ts 의 reviewableHeads).
// 이 큐가 적지 않은 보류가 이미 있으면 그대로 둔다. 덮으면 읽지 않은 커밋의 보류가 느슨해진다
function recordUnconfirmed(state: StepState, n: string, read: string): void {
  const mine = temporary.get(state) ?? new Map<string, UnreadHold>()
  temporary.set(state, mine)
  const hold = { checked: read, head: read, at: new Date().toISOString() }
  tryRecord(n, () => {
    const now = readUnreadHolds(state.repoDir)[n]
    if (now !== undefined && !sameHold(now, mine.get(n))) return
    recordUnreadHold(state.repoDir, Number(n), hold)
    mine.set(n, hold)
  })
}

// 다시 판정해 읽지 않은 커밋이 없다고 확인했다. 이 큐가 적은 임시 기록만 지운다
function confirmed(state: StepState, n: string): void {
  const hold = temporary.get(state)?.get(n)
  if (hold === undefined) return
  try {
    if (sameHold(readUnreadHolds(state.repoDir)[n], hold)) clearUnreadHolds(state.repoDir, [Number(n)])
    temporary.get(state)?.delete(n)
  } catch (e) {
    out(`경고: ${n} 확인하지 못한 커밋의 임시 보류 기록을 지우지 못했다: ${oneLine((e as Error)?.message ?? String(e))}`)
  }
}

// 이 PR 을 다시 판정할 기회가 남지 않았는가. 넘겨받은 PR 은 이 큐가 다시 보지 않는다. 직접 건 큐가 넘겼으면 그 큐가 제 차례에 다시 본다
const lastLook = (state: StepState) => (state.expectHead !== null ? !state.joinReturns : state.rechecking || !state.o.continueOnHold)

function unconfirmedCommits(state: StepState, what: string, from: string, to: Head, why: string): Unconfirmed {
  const n = state.p.n
  recordUnconfirmed(state, n, from)
  const next = lastLook(state) ? `새 커밋을 확인하고 \`orch queue merge ${n}\` 로 다시 건다` : "정리 전에 다시 판정한다"
  return new Unconfirmed(`${n} ${what} ${moved(from, to)}. 원격을 받지 못해 새 커밋을 확인하지 못했다(${oneLine(why)}). ${next}`)
}

// 읽지 않은 커밋이 섞인 PR 의 보류. 정리 전에 다시 판정하지 않는다
export function unreadCommits(state: StepState, what: string, from: string, to: Head, rows = addedCommits(state, from, to)): UnreadCommits {
  const n = state.p.n
  return new UnreadCommits(`${n} ${what} ${moved(from, to)}. ${addedText(rows)}. 새 커밋을 읽고 \`orch queue merge ${n}\` 로 다시 건다`, from, to.headRefOid)
}

// from 에서 to 로 바뀐 HEAD 에 worker 나 사람의 커밋이 섞였으면 UnreadCommits 를, 원격을 받지 못해 가려내지 못했으면 Unconfirmed 를 던진다.
// base 는 기준 브랜치 합치기뿐, rewound 는 더해진 커밋이 없는 것이다
export function refuseUnread(state: StepState, what: string, from: string, to: GatePr): "base" | "rewound" {
  const added = addedKind(state, to, from)
  const rows = added.kind === "base" ? [] : addedCommits(state, from, to)
  if (added.kind === "unknown" && rows?.length !== 0 && !hasOwnCommit(from, to.headRefOid)) throw unconfirmedCommits(state, what, from, to, added.why)
  if (rows === null || rows.length > 0) throw unreadCommits(state, what, from, to, rows)
  confirmed(state, state.p.n)
  return added.kind === "base" ? "base" : "rewound"
}

// PR 을 읽을 때마다 부른다. 처음 확인한 HEAD 와 다르면, 읽지 않은 커밋이 없을 때만 이어 간다.
// 넘겨받은 PR(expectHead)은 상주 루프가 판정한 HEAD 와 startPr 이 따로 비교한다
export function checkReadHead(state: StepState): void {
  const { n, ph } = state.p
  if (state.expectHead !== null) return
  const failed = state.unreadableHeads.get(n)
  if (failed !== undefined) throw new UnreadCommits(`${n} 큐를 걸 때 HEAD 를 읽지 못했다(${failed}). 그 뒤 올라온 커밋을 가려낼 수 없어 머지하지 않는다`, "", ph)
  const read = state.readHeads.get(n)
  if (read === undefined) state.readHeads.set(n, ph)
  if (read === undefined || read === ph) {
    confirmed(state, n)
    return
  }
  if (refuseUnread(state, "처음 확인한 뒤", read, headOf(state, ph)) === "base") state.followHead(n, ph)
  else state.readHeads.set(n, ph)
}

// 큐가 기준 브랜치를 합친 뒤 읽은 HEAD(next)에 다른 커밋이 섞였으면 던진다. from 은 합치기 전의 HEAD 이고, 계약 합치기를 push 했으면 그 커밋이다
export function checkQueueMerge(state: StepState, from: string, next: string): void {
  // 계약 합치기는 이 큐가 만들어 push 한 커밋이다. 아래에서 확인하지 못해 다시 판정할 때 읽지 않은 커밋으로 보지 않게 먼저 옮긴다
  if (from !== state.p.ph) state.followHead(state.p.n, from)
  if (from !== next) refuseUnread(state, "기준 브랜치를 합치는 동안", from, headOf(state, next))
}

// 읽지 않은 커밋으로 보류한 PR 을 적어 상주 루프가 앞 커밋의 리뷰로 다시 걸지 않게 한다(lib/queue/unread-hold.ts). 적지 못해도 보류는 그대로다
export function recordUnread(state: StepState, n: string, unread: Pick<UnreadCommits, "checked" | "head">): void {
  tryRecord(n, () => recordUnreadHold(state.repoDir, Number(n), { checked: unread.checked, head: unread.head, at: new Date().toISOString() }))
}

function tryRecord(n: string, record: () => void): void {
  try {
    record()
  } catch (e) {
    out(`경고: ${n} 읽지 않은 커밋의 보류를 적지 못했다. 상주 루프가 다시 걸 수 있다: ${oneLine((e as Error)?.message ?? String(e))}`)
  }
}

// 넘겨받은 PR 의 HEAD 가 넘길 때 판정한 HEAD(expectHead)와 다르다. 큐는 받지 않고 돌려보내므로, 읽지 않은 커밋이 섞였는지 여기서 보고 적는다. 섞였으면 true 다.
// 원격을 받지 못해 가려내지 못했으면 false 다. 임시 기록은 refuseUnread 가 이미 적었다
export function noteHandedUnread(state: StepState, judged: string): boolean {
  try {
    refuseUnread(state, "넘긴 뒤", judged, headOf(state, state.p.ph))
    return false
  } catch (e) {
    if (e instanceof Unconfirmed) return false
    if (!(e instanceof UnreadCommits)) throw e
    recordUnread(state, state.p.n, e)
    return true
  }
}
