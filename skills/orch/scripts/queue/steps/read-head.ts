// 큐가 처음 확인한 HEAD 뒤에 worker 나 사람이 올린 커밋은 아무도 읽지 않은 것이라 머지하지 않는다.
// 큐는 PR 마다 처음 확인한 HEAD(state.readHeads)를 기억한다. 기준 브랜치 합치기만 더해졌을 때 그 값을 새 HEAD 로 옮긴다(state.followHead).
// PR 을 다시 읽는 모든 길(정리 전 재판정, 앞지르기에서 돌아온 차례, 한도 재개, 기준 브랜치 이름 변경)이 startPr 에서 checkReadHead 를 지난다.

import { fetchPrHead } from "../../lib/pr/conflicts.ts"
import { oneLine } from "../../lib/output.ts"
import { run } from "../../lib/proc.ts"
import type { StepState } from "./model.ts"
import { UnreadCommits } from "./model.ts"
import { githubBaseMerge } from "./pr.ts"
import type { GatePr } from "./pr.ts"
import { git } from "./runtime.ts"

// 보류 글에 제목까지 적는 커밋의 수와 제목 길이
const LISTED = 5
const TITLE_MAX = 80
// 큐를 걸 때 HEAD 를 읽는 시간의 상한
const HEADS_MS = 30_000

type Head = Pick<GatePr, "headRefOid" | "headRefName" | "baseRefName">

const headOf = (state: StepState, head: string): GatePr => ({ state: "OPEN", mergeable: "", headRefOid: head, headRefName: state.p.branch, baseRefName: state.p.base })

// 큐를 건 뒤 차례가 오기 전에 올라온 커밋도 알아채게, 잠금을 기다리기 전에 모든 PR 의 HEAD 를 적는다.
// GitHub API 조회를 늘리지 않게 git 호출 한 번으로 읽는다. 읽지 못한 PR 은 처음 판정할 때의 HEAD 를 쓴다
export function noteQueuedHeads(state: StepState): void {
  const refs = new Map(state.o.items.map((item) => item.split(":")[0]).map((n) => [`refs/pull/${n}/head`, n]))
  const done = run(["git", "ls-remote", "origin", ...refs.keys()], { timeoutMs: HEADS_MS })
  if (done.code !== 0) return
  for (const line of done.stdout.split("\n")) {
    const [head, ref] = line.split("\t")
    const n = refs.get(ref ?? "")
    if (n !== undefined && head) state.readHeads.set(n, head)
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

// 읽지 않은 커밋이 섞인 PR 의 보류. 정리 전에 다시 판정하지 않는다
export function unreadCommits(state: StepState, what: string, from: string, to: Head, rows = addedCommits(state, from, to)): UnreadCommits {
  const n = state.p.n
  const move = `checked=${from.slice(0, 8)} now=${to.headRefOid.slice(0, 8)}`
  return new UnreadCommits(`${n} ${what} HEAD 가 바뀌었다 ${move}. ${addedText(rows)}. 새 커밋을 읽고 \`orch queue merge ${n}\` 로 다시 건다`)
}

// from 에서 to 로 바뀐 HEAD 에 worker 나 사람의 커밋이 섞였으면 던진다. base 는 GitHub 가 만든 기준 브랜치 합치기뿐, rewound 는 더해진 커밋이 없는 것이다
export function refuseUnread(state: StepState, what: string, from: string, to: GatePr): "base" | "rewound" {
  if (githubBaseMerge(state, to, from)) return "base"
  const rows = addedCommits(state, from, to)
  if (rows === null || rows.length > 0) throw unreadCommits(state, what, from, to, rows)
  return "rewound"
}

// PR 을 읽을 때마다 부른다. 처음 확인한 HEAD 와 다르면, 읽지 않은 커밋이 없을 때만 이어 간다.
// 넘겨받은 PR(expectHead)은 상주 루프가 판정한 HEAD 와 startPr 이 따로 비교한다
export function checkReadHead(state: StepState): void {
  const { n, ph } = state.p
  if (state.expectHead !== null) return
  const read = state.readHeads.get(n)
  if (read === undefined) state.readHeads.set(n, ph)
  if (read === undefined || read === ph) return
  if (refuseUnread(state, "처음 확인한 뒤", read, headOf(state, ph)) === "base") state.followHead(n, ph)
  else state.readHeads.set(n, ph)
}

// 큐가 기준 브랜치를 합친 뒤 읽은 HEAD(next)에 다른 커밋이 섞였으면 던진다. from 은 합치기 전의 HEAD 이고, 계약 합치기를 push 했으면 그 커밋이다.
// 큐가 부른 update-branch 의 커밋은 from 바로 위의 병합 커밋 하나다. GitHub Enterprise 는 committer 가 달라 그 커밋을 꼴로만 알아본다
export function checkQueueMerge(state: StepState, from: string, next: string, pushed: boolean): void {
  if (from === next) return
  const now = headOf(state, next)
  const enterprise = !pushed && state.p.apiHost !== "github.com"
  const merged = enterprise ? mergeOnTop(state, from, now) : null
  if (merged === next) return
  refuseUnread(state, "기준 브랜치를 합치는 동안", merged ?? from, now)
}

// from 바로 위의 병합 커밋. 없으면 null 이다
function mergeOnTop(state: StepState, from: string, to: Head): string | null {
  fetchPrHead(state.repoDir, { number: Number(state.p.n), headRefName: to.headRefName, headRefOid: to.headRefOid, isCrossRepository: state.p.cross })
  const done = git("log", "--first-parent", "--reverse", "--format=%H %P", `${from}..${to.headRefOid}`)
  const [sha, parent, merged] = done.code === 0 ? (done.stdout.split("\n")[0] ?? "").split(" ") : []
  return sha && parent === from && merged ? sha : null
}
