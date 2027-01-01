// .orch/board.json 의 형식. 읽고 쓰는 곳은 modules/work-board/store.ts 이고, 항목을 고치는 동작은 ops.ts 다.
//
// 기본 위치는 Git 작업 트리의 `.orch/board.json` 이다. Git 밖에서 시작한 세션은 홈의 `.orch/board.json` 을 쓴다. 설정 `finish.board` 로 명시한 위치가 기본값보다 앞선다.
// 옛 `.omc` 경로의 보드는 읽지 않고, 그 파일만 남았으면 옮길 자리를 알린다. 경로 선택은 path.ts 와 `orch paths check` 의 출력에, 이전 방법은 extensions/work-board/README.md 에 있다.
// 줄을 통째로 바꾸거나 항목과 단계를 지우는 쓰기는 앞 파일을 `<보드 파일>.bak` 에 한 세대 남긴다.
// 명령마다 어느 칸을 어떻게 쓰는지는 extensions/work-board/bin/board.ts 의 머리 주석이 정한다.
import { workFolderRel } from "../../skills/orch/scripts/lib/work-folder.ts"
import { boardFormatProblem } from "./format.ts"
import { normalizeLines } from "./item.ts"

export const STORED = {
  path: workFolderRel("board.json"),
  summary: "작업 현황 보드의 항목마다 상태, 단계 줄, PR, 맡은 worker 를 적는다.",
  cleanup:
    "파일은 지우지 않는다. 루프는 완료 후 24시간이 지난 보드 전용 카드를 본문과 복구 사본에서 정리한다. 그 밖의 항목은 `orch board del` 이 지우고, 아침 정리(`orch board tidy`)는 다른 항목에 합친 항목을, 맥 사이 인계는 넘긴 원본 항목을, 시작하지 않고 대기 목록에서 빠진 클라우드 작업은 그때 만든 그대로인 항목을 지운다.",
}

// `details` 와 `next` 의 줄 하나. 번호로 시작하는 줄은 진행률에 세는 단계고, 번호 없는 줄은 세지 않는 참고 줄이다
export type Line = {
  // 앞의 끝냄 표시(`✓`, `[x]`, `[ ]`, `▶`, `◇`)를 뗀 글
  text: string
  done: boolean
}

// PR 줄에 걸린 실제 PR 하나
export type RowPr = {
  // 저장소의 주 checkout 경로. 모르면 빈 글이다
  repo: string
  number: number
  // 머지를 확인하면 참으로 둔다
  merged?: boolean
}

// 기능 항목의 PR 줄 하나. 규칙은 pr-rows.ts 가 정한다
export type PrRow = {
  // 항목 안에서 바뀌지 않는 식별자(r1, r2). 표의 순번이 바뀌어도 그대로다
  id: string
  // 지금 "PR 나눔" 표의 순번. 표에서 빠진 줄은 null 이다
  number: number | null
  // 표에서 빠진 줄의 옛 순번
  was?: number
  name: string
  requirements: string[]
  // 먼저 머지돼야 하는 앞 줄의 id 목록
  after: string[]
  // 자동 상태 글
  status: string
  // 자동으로 정한 기본 기다림
  wait?: string
  // 코디네이터가 적은 진행 문구와, 적을 때의 자동 상태
  progress?: { text: string; status: string }
  // 코디네이터가 적은 기다림
  "wait-note"?: string
  // 마지막으로 성공한 조회에서 읽은 열린 PR 의 상태와 기다림. 머지 없이 닫힌 PR 만 남았으면 상태는 빈 글이다
  open?: { status: string; wait?: string }
  // 담당 worker 의 결정 질문이 열려 있는지
  decision?: boolean
  prs: RowPr[]
}

// 배포 뒤 확인 정의 하나. 실행 상태는 `store/board/board-checks.json` 에 있다
export type StepCheck = {
  // 확인을 붙인 단계 번호
  step: number
  // 루프가 돌릴 명령. `orch board check` 의 `--command` 값이다
  run: string
  // 출력에 있어야 할 글
  expect: string
  pr: string
  // 붙인 시각(밀리초 ISO)
  attachedAt: string
  // 붙일 때의 단계 글에서 번호를 뺀 것. 없는 옛 정의도 읽는다. 루프가 끝내기 직전에 같은 단계인지 본다. clear-done 이 번호를 다시 매겨도 그대로다
  body: string
}

// 보드에 반영한 게시 거절 하나. 보드 변경과 함께 써서 재시도에서 같은 보드 변경을 건너뛴다
export type DeclineMarker = {
  // 카드 ID
  id: string
  version: number
  closedAt: string
}

// 자동 반영이 바꾼 줄과 칸의 값
export type Nested = {
  // 단계 번호("3")마다 {text, done, in}. in 은 원래 칸(details, next)이다. 단계가 아닌 줄은 "rest:details", "rest:next" 한 덩어리로 자리(at)와 함께 둔다
  lines: Record<string, unknown>
  // 항목의 칸 이름마다의 값. worker 줄의 값은 "feature-report@<워크트리>", "pr-row@<워크트리>", PR 줄은 "pr-row:<id>" 와 "pr-rows-order" 로 적는다. 없던 값은 null 이다
  fields: Record<string, unknown>
}

// 마지막 자동 반영 하나. 규칙은 extensions/work-board/references/behavior.md 의 「자동 반영 기록과 되돌리기」 가 정한다
export type AutoRecord = {
  // merge, link, check, audit
  kind: string
  // PR 번호. audit(orch board audit --apply)는 PR 이 아니라 실행 시각이다. 실행마다 기록을 따로 두려는 것이다
  pr: string
  // 처음 기록한 시각. 같은 반영의 다음 명령이 기록을 늘려도 그대로다
  at: string
  before: Nested
  after: Nested
  // 반영 뒤 사람이 pr-row --detach, --move 로 줄을 고쳤으면 true. 되돌릴 때 줄을 고친 일이 바꾼 상태와 칸을 지킨다. 없으면 고치지 않은 것이다
  rowsFixed?: boolean
}

// 항목의 worker 줄 하나. 같은 워크트리로 다시 띄우면 이 줄을 바꾸고 역할은 유지한다. 브랜치는 줄의 값이며 열쇠에 넣지 않는다.
// 이 줄만 바꾸면 stepAt 과 단계 줄 지문은 그대로다
export type Worker = {
  // impl(구현), follow(후속), review(리뷰), verify(검증)
  role: string
  dispatch: string | null
  // 워크트리 이름. 줄의 열쇠다
  worktree: string
  branch: string | null
  // PR 번호 또는 null. 리뷰와 검증은 대상 PR 이다
  pr: unknown
  // 앞 PR 이 열린 채 새 브랜치로 붙은 후속 줄만 갖는 그 PR 의 단계 번호. `merge=M`(기본 "PR 머지" 한 줄)이나 옛 두 줄 항목의 `pr=N,merge=M` 이다.
  // 끝난 단계 지우기(`orch board clear-done`)가 끝난 PR 단계를 지우면 `merge=M` 만 남고, merge 단계까지 지우면 칸을 지운다
  stages?: string
  // 이 worker 가 배정된 PR 줄의 고정 id. 지시서의 `board.pr_row` 는 설계 표의 번호이고, 띄울 때 id 로 바꿔 적는다. 이 worker 가 연 PR 은 그 줄에 걸린다
  "pr-row"?: string
  // 배정된 PR 줄이 새 "PR 나눔" 표에서 없어져 배정이 풀렸다는 표시. 다시 배정하면 지운다
  "pr-row-lost"?: boolean
  // 이 PR 이 맡은 기능 단계 번호를 쉼표로 이은 값. 끝난 단계를 지우면 남은 번호를 다시 매긴다
  "feature-steps"?: string
  // `1=3,2=4`. 지시서 "할 일" 번호와 보드 단계 번호의 짝이다. PR 없는 지시서로 단계를 만든 줄만 갖는다.
  // 루프가 `worker_done` 의 `steps=` 를 단계 번호로 옮길 때 쓴다. 끝난 단계 지우기가 번호를 다시 매기면 함께 바꾼다
  "todo-steps"?: string
  // PR 없이 맡은 기능 단계의 성공 보고를 반영했는지. pending 은 반영 전, done 은 반영 후다
  "feature-report"?: "pending" | "done"
  // working, done, lost(보고 없이 끊김)
  status: string
  // 더하거나 다시 띄운 시각. 같은 dispatch 를 되살릴 때는 그대로다
  at: string
  // 끝난 시각. 일하는 중이면 null
  endedAt: string | null
}

// 항목 하나. 줄 목록 말고는 손으로 고친 파일의 값이 그대로 들어와 unknown 이다. 쓰는 자리가 값을 보고 좁힌다.
// "set 으로 쓰지 못한다" 는 칸은 전용 동작만 쓴다
export type Item = Record<string, unknown> & {
  // 글 id. 숫자 id 는 찾지 못한다
  id: string
  title?: unknown
  // decide(결정 필요), doing(진행 중), wait(대기), done(완료)
  status?: unknown
  owner?: unknown
  // 1부터 Number.MAX_SAFE_INTEGER 까지의 정수. 작을수록 같은 상태 묶음에서 먼저 보인다. 같은 값이거나 값이 없는 항목끼리는 파일 순서를 따른다. 값을 지우면 칸을 생략한다
  priority?: unknown
  // PR 번호. 하나면 숫자(555), 여럿이면 쉼표로 이은 글("492, 495")이다
  pr?: unknown
  // 이미 처리한 머지 PR. 꼴은 pr 과 같다
  "merged-pr"?: unknown
  // 대표 worker 의 워크트리 이름. 대표는 가장 최근의 작업 중 구현, 후속 줄이다. 그런 줄이 없으면 마지막 값을 두고, 리뷰와 검증 줄은 대표가 되지 않는다.
  // 대상 항목을 못 찾아 새로 만든 리뷰 항목은 리뷰 worker 를 대표로 둔다
  worktree?: unknown
  // 대표 worker 의 브랜치
  branch?: unknown
  // 업무(두레이 등) 주소. http 나 https 로 시작한다. `orch board set --task`, 띄울 때(지시서 주소), 루프의 주소 만들기가 쓴다
  task?: unknown
  // 업무 번호. 칩의 글이다. 어댑터가 맞춘 꼴(`한글-프로젝트/458`, `PROJ-12`)로 저장하고 공백과 줄바꿈이 든 값은 거절한다.
  // `orch board set --task-ref`, 띄울 때, PR 을 연결할 때 쓴다
  "task-ref"?: unknown
  // `끝낸 단계/전체 단계`(7/10). 단계 줄로 나타낼 수 없을 때만 적고, 단계 줄을 센 값보다 앞선다
  // decide 항목에서는 고를 안을 적은 글이다. 그 밖의 항목에 PR 줄을 만들거나, PR 줄이 남은 decide 항목이 doing 이 되면 지운다
  progress?: unknown
  // 사건과 단계 번호의 짝(`pr=1,merge=2,deploy=3,release=4`)
  stages?: unknown
  // 하위 항목의 줄. 단계 줄이 있으면 진행률을 여기서 세고, 없으면 next 에서 센다. 옛 글(문자열)은 읽을 때 줄로 바꾸고 다음 쓰기 때 저장한다
  details?: unknown
  // 다음 할 일의 줄. 꼴은 details 와 같다
  next?: unknown
  // worker 줄(Worker) 목록. 칸이 없는 옛 항목은 대표 칸(worktree, branch)으로 읽는다.
  // 띄우기가 worker-add 로 줄을 쓰고, 보드 맞추기가 끝난 dispatch 와 사라진 워크트리를 보고 worker-end 를 부른다. 줄과 대표 칸은 같은 잠금 안에서 바뀐다.
  // 옛 대표를 처음 옮길 때 이력의 워크트리와 Orca dispatch 가 살아 있는지 보고, 끝났으면 끝난 줄로 남긴다. 옛 대표 워크트리가 비었으면 옮길 줄을 만들지 않는다.
  // Orca 조회 실패는 모름으로 보고 작업 중으로 옮겨 다음 맞추기에서 확인한다. 이렇게 정한 까닭은 docs/features/board/board-item-workers/design.md 의 「결정」 에 있다
  workers?: unknown
  // 저장소 기준 기능 폴더 경로. 스펙 PR 에서 기능 폴더를 확인하기 전에는 생략한다
  feature?: unknown
  // 기능 폴더가 속한 저장소의 주 checkout 실경로. feature 와 함께 쓴다
  "feature-repo"?: unknown
  // 기능의 마지막 단계를 머지한 PR 번호. 끝난 단계 줄을 정리한 뒤에도 남은 단계가 끝나면 항목을 닫는 데 쓴다
  "feature-final-pr"?: unknown
  // PR 없이 기능의 마지막 단계를 끝낸 worker 의 dispatch id
  "feature-final-report"?: unknown
  // 기능 항목의 PR 줄(PrRow) 목록. 설계의 "PR 나눔" 표로 만든다. set 으로 쓰지 못한다
  "pr-rows"?: unknown
  // PR 줄에 마지막으로 적용한 설계 PR 의 머지 커밋. 같은 설계를 두 번 적용하지 않고 더 새 설계만 적용하는 데 쓴다
  "pr-rows-design"?: unknown
  // `orch request` 로 받은 요청 항목의 보낸 저장소 이름. 같은 저장소 안의 요청이면 생략한다. 창이 제목 앞 `[<이름> 요청]` 으로 그린다
  "request-from"?: unknown
  // 보낸 쪽 요청 항목의 받는 저장소 이름. 창이 제목 앞 `[<이름> 에 보낸 요청]` 으로 그린다
  "request-to"?: unknown
  // 항목의 GitHub 이슈 주소(`https://github.com/<owner>/<repo>/issues/<번호>`). 두 맥 협업의 맡음 판정과 인계가 읽는다. 없으면 맡음 확인 없이 동작한다
  issue?: unknown
  // 이슈 판정으로 쓴 맡은 쪽 표시 글(`맡음: <계정> / <맥 이름>`, `넘기는 중: <보내는 맥> → <받는 맥>`, `맡은 쪽 없음`).
  // `orch board claim` 과 인계가 쓰고 창이 issue 와 함께 칩으로 그린다. 판정은 skills/orch/scripts/lib/distribution/claims.ts 가 맡는다
  claim?: unknown
  // 끝나지 않은 맥 사이 인계 번호(`ho-<시각>-<글자>`). 보내는 맥은 원본을 내릴 때까지, 받는 맥은 회신할 때까지 둔다.
  // `board.ts del --if-handoff` 가 이 값이 같을 때만 지운다. 기록은 `store/board/handoffs/` 에 있다
  handoff?: unknown
  // `orch board set <항목> done --reason "<이유>"` 로 끝나지 않은 wait 단계를 남긴 채 완료할 때 적은 이유. 없으면 생략한다. 자동 완료는 쓰지 않는다
  "done-reason"?: unknown
  // 아침 정리(`orch board tidy`)가 이 항목에 합친 항목의 id 목록. 이 칸이 있으면 PR 머지가 그 PR 의 단계만 끝내고, 지시서에 적힌 옛 id 는 이 항목으로 찾는다.
  // set 으로 쓰지 못한다. 규칙은 docs/features/board/board-morning-tidy/design.md 에 있다
  absorbed?: unknown
  // 항목을 만든 시각. set 으로 새 항목을 만들 때와 worker-add 가 항목을 만들 때 남긴다. 다른 세션 PR 연결은 이 시각보다 먼저 머지된 PR 을 기록하지 않는다.
  // 이 칸이 없으면 가장 이른 worker 줄의 at, 그것도 없으면 연결 기록에 남긴 처음 본 시각으로 견준다
  createdAt?: unknown
  // status, details, next 를 마지막으로 바꾼 시각. 새 항목도 남긴다. 제목만 바꾸거나 같은 줄을 다시 쓰면 그대로다. 창이 worker 없이 남은 단계의 경과 시간을 잰다
  stepAt?: unknown
  // 완료 전환 시각. 단계나 제목을 고쳐도 유지하고 재개할 때 지운다.
  completedAt?: unknown
  // 완료 상태를 유지하며 설명을 바꾼 경우에만 해당 stepAt을 기록한다.
  completedEditAt?: unknown
  // 마지막 단계 시각을 옮긴 옛 기록은 실제 만료 처리에 쓰지 않는다.
  completionEstimated?: unknown
  // 마지막 자동 반영 하나(AutoRecord). set 으로 쓰지 못하고 창에 그리지 않는다
  "auto-undo"?: unknown
  // 되돌린 머지와 연결의 PR 번호 목록. 확인 통과를 되돌린 경우는 넣지 않고, 다시 연 단계의 checks 정의를 지운다
  "auto-undone"?: unknown
  // 보드에 반영한 게시 거절(DeclineMarker) 목록. 칸이 없으면 빈 목록으로 본다. 새 거절을 반영할 때 닫힌 시각이 7일을 넘긴 표지를 지운다
  "approval-decline-handled"?: unknown
  // 배포 뒤 확인 정의(StepCheck) 목록. set 으로 쓰지 못한다
  checks?: unknown
}

// 파일 전체. 모르는 칸은 그대로 두고 다시 쓴다. updatedAt 은 마지막으로 저장한 시각(`2026-10-24T15:00:00+09:00` 꼴)이다
export type Board = Record<string, unknown> & { items: Item[]; updatedAt?: unknown }

// details 와 next 의 줄을 {text, done} 으로 바꾼다. 받은 항목을 고친다
export function normalizeItem(item: Item): void {
  for (const key of ["details", "next"]) {
    if (key in item) item[key] = normalizeLines(item[key])
  }
}

// 파일의 글을 보드로 바꾼다. JSON 이 아니거나 옛 형식이거나 줄 객체에 text 가 없으면 던진다. file 은 안내에만 쓴다
export function parseBoard(text: string, file: string): Board {
  const board = JSON.parse(text) as Record<string, unknown>
  const problem = board.items === undefined ? "보드 items 가 목록이 아니다" : boardFormatProblem(board)
  if (problem) throw new Error(`${problem}: ${file}`)
  const items = board.items as Item[]
  for (const item of items) normalizeItem(item)
  return { ...board, items }
}
