// 보드 사진에 쓰는 예시 저장소와 응답. 가게 주문 서비스를 지어냈고 실제 저장소, 사람, 내부 주소를 넣지 않는다.
// overview 는 창 전체(docs/images/board.png), progress 는 진행 중 칸(extensions/work-board/working-indicator.png)이다.
// full 은 문서에 쓰지 않고 화면을 고치기 전후를 비교할 때 쓴다. 긴 제목, 요청, 함께 기다리는 항목, 클라우드, 실패, 끊긴 worker, 완료를 모두 담는다(demo-full.ts).
// look-ask, look-none, look-stuck 은 「지금 볼 것」 의 세 경우를 전후로 비교할 때 쓴다(demo-look.ts).
// sync-idle, sync-running, sync-compare, sync-fail 은 단축키 줄과 상태 동기화 줄의 네 경우다(demo-sync.ts).

import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "../../lib/spawn.ts"
import { newCloudRecord } from "../../../skills/orch/scripts/lib/cloud/records.ts"
import { OLD_FOLDER } from "../../../skills/orch/scripts/lib/work-folder.ts"
import { refreshStore } from "../../../skills/orch/scripts/lib/board/refresh-state.ts"
import type { Result } from "../../../skills/orch/scripts/lib/board/refresh-state.schema.ts"
import { renderVerification } from "../../../skills/orch/scripts/core/verifications.schema.ts"
import { saveText } from "../../../skills/orch/scripts/lib/fs.ts"
import { verificationFile } from "../../../skills/orch/scripts/lib/verification/store.ts"
import { fullClouds, fullItems, fullPrs, fullWorkers } from "./demo-full.ts"
import { LOOK_SCENES, lookClouds, lookItems, lookPrs, lookVerifications, lookWorkers, type LookScene } from "./demo-look.ts"
import { SYNC_SCENES, syncSummary, type SyncScene } from "./demo-sync.ts"

export type Scene = "overview" | "progress" | "full" | LookScene | SyncScene
export const isLook = (scene: Scene): scene is LookScene => (LOOK_SCENES as readonly Scene[]).includes(scene)
const isSync = (scene: Scene): scene is SyncScene => (SYNC_SCENES as readonly Scene[]).includes(scene)
export type Fixture = {
  // gh api 가 답하기까지 기다리는 초. 회차가 도는 중인 화면을 찍는다
  slowApi?: number
  run: string
  url: string
  prs: unknown[]
  workers: unknown[]
  questions: unknown[]
  terminals: { handle: string; ago: number }[]
}
export type Demo = { board: unknown; config: unknown; loopLog: string; queueTurn: unknown; approvals: unknown; fixture: Fixture; refresh: Record<string, Result> }

const RUN = "run_demo"
const REPO_URL = "https://github.com/example-shop/shop-api"

export const line = (text: string, done = false) => ({ text, done })
export const merged = (number: number) => [{ repo: "", number, merged: true }]

export const checks = (ok: number, pending = 0) => [
  ...Array.from({ length: ok }, (_, i) => ({ name: `c${i}`, conclusion: "SUCCESS" })),
  ...Array.from({ length: pending }, (_, i) => ({ name: `p${i}`, status: "IN_PROGRESS", conclusion: "" })),
]

export const pr = (number: number, title: string, headRefName: string, mergeStateStatus: string, statusCheckRollup: unknown[]) => ({
  number,
  title,
  isDraft: false,
  mergeStateStatus,
  headRefName,
  statusCheckRollup,
  author: { login: "shop-dev" },
})

export const worker = (id: string, tree: string, activity: string) => ({
  dispatchId: id,
  dispatchStatus: "dispatched",
  workerState: "ready",
  agentTerminalHandle: `term_${id}`,
  resource: { worktreeId: `demo::/work/worktrees/shop-api/${tree}` },
  projection: { host: { id: "local" }, stage: { activity }, evidence: { liveStatus: "fresh" }, liveness: { verdict: "live" } },
})

// PR 나눔 표가 있는 기능 항목. 앞 둘은 머지됐고, 셋째는 PR 이 열렸고, 넷째는 사용자의 결정을, 다섯째는 셋째의 머지를 기다린다
type Feature = { id: string; title: string; names: string[]; merged: [number, number]; open: number; openStatus: string; trees: [string, string] }

export function feature(spec: Feature, ago: (minutes: number) => string) {
  const [first, second, third, fourth, fifth] = spec.names
  const [screen, asking] = spec.trees
  const row = (number: number, name: string, after: string[], rest: object) => ({ id: `r${number}`, number, name, requirements: [`REQ${number}`], after, ...rest })
  const impl = (tree: string, dispatch: string, prRow: string, rest = {}) => ({
    role: "impl",
    worktree: tree,
    branch: tree,
    dispatch,
    status: "working",
    at: ago(90),
    "pr-row": prRow,
    ...rest,
  })
  return {
    id: spec.id,
    status: "doing",
    title: spec.title,
    stepAt: ago(20),
    details: [line("1. 기능 spec", true), line("2. 기능 technical-design", true)],
    worktree: screen,
    branch: screen,
    "pr-rows": [
      row(1, first, [], { status: "머지됨", prs: merged(spec.merged[0]) }),
      row(2, second, ["r1"], { status: "머지됨", prs: merged(spec.merged[1]) }),
      row(3, third, ["r2"], { status: spec.openStatus, open: { status: spec.openStatus }, prs: [{ repo: "", number: spec.open }] }),
      row(4, fourth, ["r2"], { status: "사용자 결정 대기", wait: "사용자 결정", decision: true, prs: [] }),
      row(5, fifth, ["r3"], { status: "차례 전", wait: "PR3 머지", prs: [] }),
    ],
    workers: [impl(screen, "d1", "r3", { pr: spec.open }), impl(asking, "d2", "r4")],
  }
}

// 장면의 보드 파일, 머지 큐 기록, 승인 대기, gh 와 orca 응답을 만든다. queuePid 는 머지 큐 역할을 하는 프로세스다
export function demoData(scene: Scene, now: Date, queuePid: number): Demo {
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
  const overview = scene !== "progress"
  const full = scene === "full"
  if (isLook(scene)) return lookData(scene, now, demoData("full", now, queuePid))
  const items = full
    ? fullItems(ago)
    : overview
      ? [
          feature(
            {
              id: "order-partial-cancel",
              title: "주문 부분 취소",
              names: ["취소 금액 계산", "취소 API", "취소 화면", "취소 알림", "정산 반영"],
              merged: [412, 418],
              open: 423,
              openStatus: "CI 대기",
              trees: ["cancel-screen", "cancel-message"],
            },
            ago,
          ),
          {
            id: "req-shop-api-12",
            status: "doing",
            title: "주문 목록에 배송 예정일 추가",
            "request-from": "shop-web",
            stepAt: ago(6),
            pr: 421,
            stages: "pr=2,merge=3",
            details: [line("1. 구현", true), line("2. PR", true), line("3. 배송 예정일 표시와 날짜가 없는 주문의 처리 확인 (#421 merge)"), line("4. dev 배포 확인")],
            workers: [{ role: "impl", worktree: "delivery-date", branch: "delivery-date", dispatch: "d0", status: "done", at: ago(90), pr: 421 }],
          },
        ]
      : [
          feature(
            {
              id: "notify-settings",
              title: "알림 설정",
              names: ["설정 저장", "설정 API", "설정 화면", "야간 알림 끄기", "메일 알림"],
              merged: [402, 409],
              open: 428,
              openStatus: "리뷰 대기",
              trees: ["notify-screen", "notify-quiet-hours"],
            },
            ago,
          ),
          {
            id: "pay-retry",
            status: "doing",
            title: "결제 실패 시 한 번 더 시도",
            stepAt: ago(12),
            pr: 425,
            issue: `${REPO_URL}/issues/398`,
            claim: "맡음: shop-dev / 원격 인스턴스",
            stages: "pr=2,merge=4",
            worktree: "pay-retry",
            branch: "pay-retry",
            details: [line("1. 구현", true), line("2. PR", true), line("3. 결제 재시도와 중복 결제 방지 확인 (PR #425, #426)"), line("4. 머지")],
            workers: [{ role: "follow", worktree: "pay-retry", branch: "pay-retry", dispatch: "d3", status: "working", at: ago(90), pr: 425, "todo-steps": "1=3" }],
          },
        ]
  const approval = {
    id: "cancel-notice",
    version: 1,
    kind: "post",
    title: "부분 취소 안내 공지",
    state: "open",
    run: RUN,
    terminal: null,
    preview: { path: `/work/shop-api/${OLD_FOLDER}/preview/cancel-notice.html`, sha256: "0".repeat(64) },
    item: "order-partial-cancel",
    step: null,
    then: "고객센터 공지에 글을 등록해요",
    real: null,
    command: null,
    links: ["https://help.example.com/notices/31"],
    createdAt: ago(7),
    closedAt: null,
    press: null,
    note: null,
    reason: null,
  }
  const question = {
    id: "msg_q1",
    type: "question",
    run_id: RUN,
    to_handle: `run:${RUN}`,
    from_handle: "term_d2",
    thread_id: "msg_q1",
    created_at: ago(5),
    payload: JSON.stringify({ dispatchId: "d2", question: "결정: 부분 취소 알림을 누구에게 보낼까요\n권장: 주문한 사람에게만 보내기" }),
  }
  return {
    board: { updatedAt: ago(0), items },
    config: { queue: { auto_merge: true } },
    loopLog: `tick 1 ${ago(9)}\nAUTO-MERGE-WAIT #423 CI pending\n`,
    queueTurn: { pid: queuePid, prs: [421], pr: 421, phase: "머지", since: ago(4), held: [], run: RUN },
    approvals: overview ? { seq: 1, entries: [approval] } : null,
    refresh: overview ? {} : { "example-shop/shop-api#426": { revision: "demo", status: "failed", at: Date.parse(ago(78)), last: { kind: "pr", state: "CLOSED", stamp: ago(78) } } },
    fixture: {
      ...(scene === "sync-running" ? { slowApi: 60 } : {}),
      run: RUN,
      url: REPO_URL,
      prs: full
        ? fullPrs()
        : overview
          ? [
              pr(421, "feat(order): 주문 목록에 배송 예정일을 보여 준다", "delivery-date", "CLEAN", checks(6)),
              pr(423, "feat(order): 주문 부분 취소 화면을 만든다", "cancel-screen", "BLOCKED", checks(5, 1)),
            ]
          : [
              { ...pr(425, "feat(pay): 결제가 실패하면 한 번 더 시도한다", "pay-retry", "BLOCKED", checks(6)), reviewDecision: "REVIEW_REQUIRED" },
              pr(428, "feat(notify): 알림 설정 화면을 만든다", "notify-screen", "CLEAN", checks(6)),
            ],
      workers: full
        ? fullWorkers()
        : overview
          ? [worker("d1", "cancel-screen", "working"), worker("d2", "cancel-message", "needs-input")]
          : [worker("d1", "notify-screen", "working"), worker("d2", "notify-quiet-hours", "needs-input"), worker("d3", "pay-retry", "working")],
      questions: [question],
      terminals: [
        { handle: "term_d1", ago: 20 },
        { handle: "term_d2", ago: 310 },
        { handle: "term_d3", ago: 150 },
      ],
    },
  }
}

// 자동 머지를 켜지 않은 저장소라 설정과 큐 기록이 비어 있다. 승인 대기와 질문은 look-ask 에만 있다
function lookData(scene: LookScene, now: Date, base: Demo): Demo {
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
  const asks = scene === "look-ask"
  return {
    ...base,
    board: { updatedAt: ago(0), items: lookItems(scene, ago) },
    config: {},
    loopLog: "",
    queueTurn: null,
    approvals: asks ? base.approvals : null,
    fixture: {
      ...base.fixture,
      prs: lookPrs(scene, ago),
      workers: lookWorkers(scene),
      questions: asks ? base.fixture.questions : [],
    },
  }
}

export type DemoPaths = { repo: string; bin: string; fixture: string }

// 예시 저장소와 가짜 명령을 root 아래에 쓴다. 이미 있으면 새로 만든다. mainCommit 은 보드가 묻는 플러그인 main 의 커밋이다
export function writeDemo(root: string, scene: Scene, queuePid: number, mainCommit: string, now: Date = new Date()): DemoPaths {
  rmSync(root, { recursive: true, force: true })
  const paths: DemoPaths = { repo: join(root, "shop-api"), bin: join(root, "bin"), fixture: join(root, "fixture.json") }
  const state = join(paths.repo, OLD_FOLDER, "state")
  mkdirSync(join(state, "queue-turn"), { recursive: true })
  mkdirSync(paths.bin)
  const json = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
  const data = demoData(scene, now, queuePid)
  json(paths.fixture, data.fixture)
  json(join(paths.repo, OLD_FOLDER, "board.json"), data.board)
  const refresh = refreshStore(join(paths.repo, OLD_FOLDER, "board.json"), paths.repo, join(root, "machine"))
  refresh.init()
  refresh.save({ ...refresh.read(), results: data.refresh })
  json(join(paths.repo, OLD_FOLDER, "config.json"), data.config)
  if (data.queueTurn) json(join(state, "queue-turn", `${queuePid}.json`), data.queueTurn)
  writeFileSync(join(state, "loop.log"), data.loopLog)
  if (data.approvals) json(join(state, "approvals.json"), data.approvals)
  if (scene === "full") json(join(state, "cloud-sessions.json"), fullClouds(paths.repo, now))
  if (isLook(scene)) json(join(state, "cloud-sessions.json"), lookClouds(scene, paths.repo, now))
  if (scene === "overview" || isSync(scene)) {
    json(join(state, "refresh-summary.json"), syncSummary(isSync(scene) ? scene : "sync-idle", now))
    const startedAt = now.getTime() - 4 * 60_000
    const spec = { path: "delivery-date-check.md", title: "배송 예정일 화면 확인", branch: "delivery-date-check", model: "demo", effort: null }
    const launch = { id: "delivery-date-check", command: "launch" as const, spec: spec.path, args: [], cwd: paths.repo, item: "req-shop-api-12", registeredAt: startedAt, notifiedAt: null }
    json(join(state, "cloud-sessions.json"), [{ ...newCloudRecord(launch, spec, startedAt), state: "running", url: "https://example.com/session/delivery-date" }])
  }
  const command = (tool: string, body: string) => {
    writeFileSync(join(paths.bin, tool), `#!/bin/sh\n${body}\n`)
    chmodSync(join(paths.bin, tool), 0o755)
  }
  for (const tool of ["gh", "orca"]) command(tool, `exec "${process.execPath}" "${join(import.meta.dirname, "fake-cli.ts")}" ${tool} "$@"`)
  // 보드의 최신 버전 조회가 GitHub 에 가지 않게 한다. 찍는 때의 원격 main 과 상관없이 같은 화면이 나온다
  command("git", `case " $* " in *" ls-remote "*) printf '%s\\trefs/heads/main\\n' ${mainCommit}; exit 0;; esac\nexec /usr/bin/git "$@"`)
  command("curl", "exit 1")
  writeFileSync(join(paths.repo, "README.md"), "# shop-api\n\n보드 화면을 찍는 예시 저장소\n")
  writeFileSync(join(paths.repo, ".gitignore"), `${OLD_FOLDER}/\n`)
  // 이 맥의 git 설정(서명, 훅 틀)이 예시 저장소에 들어오지 않게 한다
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["remote", "add", "origin", REPO_URL],
    ["add", "-A"],
    ["commit", "-qm", "예시 저장소"],
  ]) {
    const done = spawnSync("git", ["-C", paths.repo, "-c", "user.name=demo", "-c", "user.email=demo@example.com", ...args], { env, encoding: "utf8" })
    if (done.status !== 0) throw new Error(`예시 저장소를 만들지 못했다: git ${args[0]}: ${done.error?.message ?? done.stderr}`)
  }
  if (isLook(scene)) {
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
    for (const [branch, events] of Object.entries(lookVerifications(ago))) saveText(verificationFile(paths.repo, branch), renderVerification(branch, events))
  }
  return paths
}
