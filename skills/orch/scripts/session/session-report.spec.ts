// 세션 마무리의 보고 묶음(report.ts)을 본다. 프로세스를 띄우지 않는다.
// 보드, 승인 파일, 개선 후보 파일은 임시 저장소에 실제로 쓰고, gh 와 git 은 withRun 가짜가, git 최상위는 withGitTop 이, Orca 저장소 목록은 deps 가 답한다.
// 묶음 순서와 루프 상태 줄과의 관계는 session-wrapup.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { PR_LIMIT } from "../../../../extensions/work-board/bin/github.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { real } from "../lib/fs.ts"
import { withRun, type RunResult } from "../lib/proc.ts"
import { orchDir, pathOf } from "../lib/paths.ts"
import type { FeedbackRepo } from "../lib/records/feedback-loop.ts"
import { render } from "../lib/records/feedback.ts"
import { doneTodaySection, readReport, REPORT_TITLES, type ReportDeps, type ReportSection } from "./report.ts"
import { render as renderKnowledge } from "../core/knowledge.ts"
import { localDate } from "../lib/records/study.ts"

const KEYS = ["GH", "ORCH_DIR", "GIT_CEILING_DIRECTORIES"] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))

type Json = Record<string, unknown>
let repo: string
let prs: Json[] | "fail"
let repos: FeedbackRepo[] | "fail"

function fake(argv: string[]): RunResult {
  const cmd = basename(argv[0])
  if (cmd === "gh") {
    if (prs === "fail") return { code: 1, stdout: "", stderr: "gh: 연결 실패\n", timedOut: false }
    return { code: 0, stdout: JSON.stringify(prs), stderr: "", timedOut: false }
  }
  if (cmd === "git") return { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false }
  return { code: 0, stdout: "", stderr: "", timedOut: false }
}

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}

const boardFile = () => join(repo, ".orch", "board.json")
const approvals = (entries: Json[]) => write(join(repo, ".orch", "state", "approvals.json"), { entries })

function pr(number: number, title: string, extra: Json = {}): Json {
  return { number, title, isDraft: false, mergeStateStatus: "CLEAN", headRefName: `feat/${number}`, statusCheckRollup: [{ name: "Tests", conclusion: "SUCCESS" }], author: { login: "me" }, ...extra }
}

// 저장소의 후보 폴더에 후보 파일 하나를 쓴다
function candidate(repoPath: string, slug: string, status: string, target: string): void {
  write(
    join(pathOf("feedback", repoPath), `${slug}.md`),
    render(`${slug} 제목`, { 스킬: "orch", 대상: target, 상황: "실행", 문제: "실패", "바라는 기능": "개선", 근거: "log:1", 판단: "확인", 상태: status }),
  )
}

function brokenCandidate(repoPath: string, slug: string): void {
  write(join(pathOf("feedback", repoPath), `${slug}.md`), "# 옛 형식 후보\n본문\n")
}

async function report(extra: Partial<ReportDeps> = {}): Promise<Record<string, { items: string[]; failed: boolean }>> {
  const deps: ReportDeps = {
    repos: () => {
      if (repos === "fail") throw new Error("orca 연결 실패")
      return repos
    },
    ...extra,
  }
  const got: ReportSection[] = await withGitTop(
    () => repo,
    () => withRun(fake, () => readReport(repo, deps)),
  )
  assert.deepEqual(
    got.map((one) => one.title),
    [...REPORT_TITLES],
  )
  return Object.fromEntries(got.map((one) => [one.title, { items: one.items, failed: one.failed }]))
}

beforeEach(() => {
  repo = real(tempDir("session-report-"))
  process.env.GH = "gh"
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  delete process.env.ORCH_DIR
  prs = []
  repos = [{ name: "fos-skills", path: repo }]
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe("세션 마무리 보고 묶음", () => {
  test("대기 항목 둘, 승인 카드 하나, 개선 후보 하나, 열린 PR 둘이면 묶음마다 항목이 나오고 외부 대기에는 회신 줄만 든다", async () => {
    write(boardFile(), {
      items: [
        {
          id: "deploy-wait",
          title: "배포 대기 항목",
          status: "wait",
          details: [
            { text: "1. 구현", done: true },
            { text: "2. [wait: 기획 회신] 정책 확인", done: false },
          ],
        },
        { id: "plain-wait", title: "그냥 대기 항목", status: "wait", details: [{ text: "1. [wait] 사용자 결정", done: false }] },
        { id: "doing-item", title: "진행 중 항목", status: "doing", details: [{ text: "1. [wait: 외부 회신] 진행 중 항목의 줄", done: false }] },
      ],
    })
    approvals([
      { id: "approval-1", version: 1, state: "open", title: "PR 게시 승인", kind: "publish" },
      { id: "approval-0", version: 0, state: "done", title: "끝난 카드", kind: "publish" },
    ])
    candidate(repo, "better-wrapup", "후보", "core 스킬")
    candidate(repo, "old-one", "채택 #12", "core 스킬")
    prs = [pr(12, "두 번째", { mergeStateStatus: "DIRTY" }), pr(11, "첫 번째")]
    const got = await report()
    assert.deepEqual(got["보드 대기"].items, ["deploy-wait 배포 대기 항목", "plain-wait 그냥 대기 항목"])
    assert.deepEqual(got["외부 대기"].items, ["deploy-wait 2. [wait: 기획 회신] 정책 확인"])
    assert.deepEqual(got["승인 대기"].items, ["approval-1 PR 게시 승인"])
    assert.deepEqual(got["판정할 개선 후보"].items, ["fos-skills better-wrapup 제목 (better-wrapup)"])
    assert.deepEqual(got["열린 PR"].items, ["#11 첫 번째 (feat/11, 머지 가능)", "#12 두 번째 (feat/12, 충돌)"])
    for (const title of REPORT_TITLES) assert.equal(got[title].failed, false, title)
  })

  test("보드, 승인 파일, 피드백, 열린 PR, 지식 후보가 모두 비었으면 지식 점검 밖의 묶음은 빈 목록이고, 지식 점검은 없음 줄과 안내 줄을 가지며 실패가 없다", async () => {
    const got = await report()
    for (const title of REPORT_TITLES.filter((one) => one !== "지식 점검")) assert.deepEqual(got[title], { items: [], failed: false }, title)
    assert.deepEqual(got["지식 점검"], { items: ["오늘 적힌 지식 후보 없음", ...KNOWLEDGE_TAIL], failed: false })
  })

  test("보드 파일이 깨졌으면 보드 대기와 외부 대기만 확인 실패이고 다른 묶음은 그대로 읽는다", async () => {
    write(boardFile(), "{ 깨진 json")
    approvals([{ id: "approval-1", version: 1, state: "open", title: "승인 카드", kind: "publish" }])
    const got = await report()
    for (const title of ["보드 대기", "외부 대기"]) {
      assert.equal(got[title].failed, true, title)
      assert.match(got[title].items[0], /^확인 실패: 보드를 읽지 못했다: /)
    }
    assert.deepEqual(got["승인 대기"], { items: ["approval-1 승인 카드"], failed: false })
  })

  test("gh 가 실패하면 열린 PR 묶음만 확인 실패다", async () => {
    prs = "fail"
    const got = await report()
    assert.equal(got["열린 PR"].failed, true)
    assert.match(got["열린 PR"].items[0], /^확인 실패: gh pr list 가 실패했다: .*연결 실패/)
    assert.equal(got["보드 대기"].failed, false)
  })

  test("Orca 저장소 목록을 읽지 못하면 이 저장소의 후보는 읽되 개선 후보 묶음이 확인 실패를 담는다", async () => {
    candidate(repo, "local-one", "후보", "이 저장소")
    repos = "fail"
    const got = await report()
    assert.deepEqual(got["판정할 개선 후보"], {
      items: [`${basename(repo)} local-one 제목 (local-one)`, "확인 실패: Orca 저장소 목록을 읽지 못해 이 저장소의 후보만 읽었다: orca 연결 실패"],
      failed: true,
    })
  })

  test("이 저장소가 Orca 에 등록되지 않았어도 이 저장소의 후보를 읽고 실패로 보지 않는다", async () => {
    candidate(repo, "local-one", "후보", "이 저장소")
    repos = [{ name: "fos-skills", path: join(dirname(repo), "core-repo") }]
    const unregistered = await report()
    assert.deepEqual(unregistered["판정할 개선 후보"], { items: [`${basename(repo)} local-one 제목 (local-one)`], failed: false })
    repos = []
    const empty = await report()
    assert.deepEqual(empty["판정할 개선 후보"], { items: [`${basename(repo)} local-one 제목 (local-one)`], failed: false })
  })

  test("이 저장소의 후보 파일이 깨졌으면 확인 실패이고, 다른 저장소의 깨진 파일은 건너뜀 줄만 남기고 실패로 세지 않는다", async () => {
    const other = join(dirname(repo), "other-repo")
    brokenCandidate(other, "old-format")
    repos = [
      { name: "fos-skills", path: repo },
      { name: "other", path: other },
    ]
    const otherOnly = await report()
    assert.deepEqual(otherOnly["판정할 개선 후보"], { items: ["읽지 못해 건너뜀: other 읽지 못한 후보 형식: old-format.md"], failed: false })
    brokenCandidate(repo, "mine")
    const mine = await report()
    assert.deepEqual(mine["판정할 개선 후보"], {
      items: ["확인 실패: fos-skills 읽지 못한 후보 형식: mine.md", "읽지 못해 건너뜀: other 읽지 못한 후보 형식: old-format.md"],
      failed: true,
    })
  })

  test("core 가 아닌 저장소에서는 그 저장소의 저장소 몫 후보만 판정할 후보로 내고 다른 저장소의 파일은 읽지 않는다", async () => {
    const core = join(dirname(repo), "core-repo")
    candidate(core, "core-one", "후보", "core 스킬")
    brokenCandidate(core, "old-format")
    candidate(repo, "core-from-here", "후보", "core 스킬")
    candidate(repo, "local-one", "후보", "이 저장소")
    repos = [
      { name: "fos-skills", path: core },
      { name: "here", path: repo },
    ]
    const got = await report()
    assert.deepEqual(got["판정할 개선 후보"], { items: ["here local-one 제목 (local-one)"], failed: false })
  })

  test("큐 대기나 체크 대기만 적힌 대기 항목은 보드 대기에만 나오고 외부 대기에 들지 않는다", async () => {
    write(boardFile(), {
      items: [
        {
          id: "queue-wait",
          title: "큐 대기 항목",
          status: "wait",
          details: [
            { text: "1. [wait: 머지 큐] PR 머지", done: false },
            { text: "체크 대기 중인 PR 이 있다", done: false },
          ],
          next: [{ text: "CI 회신 대기", done: false }],
        },
      ],
    })
    const got = await report()
    assert.deepEqual(got["보드 대기"].items, ["queue-wait 큐 대기 항목"])
    assert.deepEqual(got["외부 대기"].items, [])
  })

  test("열린 PR 이 보드 한도만큼 오면 한도까지만 보였다는 줄을 덧붙인다", async () => {
    prs = Array.from({ length: PR_LIMIT }, (_, i) => pr(i + 1, `PR ${i + 1}`))
    const got = await report()
    assert.equal(got["열린 PR"].items.length, PR_LIMIT + 1)
    assert.ok(got["열린 PR"].items[PR_LIMIT].includes(`한도 ${PR_LIMIT}개까지만 보였다`))
  })

  test("열린 PR 이 보드 한도보다 하나 적으면 모두 보고하고 한도 안내를 붙이지 않는다", async () => {
    prs = Array.from({ length: PR_LIMIT - 1 }, (_, i) => pr(i + 1, `PR ${i + 1}`))
    const got = await report()
    assert.equal(got["열린 PR"].items.length, PR_LIMIT - 1)
    assert.ok(!got["열린 PR"].items.some((item) => item.includes("한도")))
  })
})

const KNOWLEDGE_TAIL = [
  "출처 꼴 예: 실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD",
  "대화에서 몇 달 뒤에도 맞고, 소스코드와 설정과 저장소 문서와 그 서비스의 위키로 알 수 없는 사실을 놓쳤으면 orch knowledge add --criteria-checked 로 적는다",
]

// 이 저장소의 지식 후보 폴더에 후보 파일 하나를 쓴다
function knowledge(id: string, topic: string, status: string, facts: { date: string; from: string; source?: string }[]): void {
  write(
    join(pathOf("knowledge", repo), `${id}.md`),
    renderKnowledge(
      { 종류: "새 사실", 층: "team", 주제: topic, 상태: status, "적은 날": facts[0].date },
      facts.map((f) => ({ date: f.date, fact: `${topic} 사실`, source: f.source ?? "", from: f.from })),
    ),
  )
}

describe("세션 마무리의 지식 점검 묶음", () => {
  test("REPORT_TITLES 의 마지막은 지식 점검이다", () => {
    assert.equal(REPORT_TITLES.at(-1), "지식 점검")
  })

  test("오늘 사실 줄이 있는 후보 둘(보류 하나, worker 가 적은 하나)을 세고 어제 줄만 있는 후보는 세지 않는다", async () => {
    const now = new Date("2026-12-14T12:00:00+09:00")
    knowledge("2026-12-14-aaaaaaaa", "배포 창", "보류", [{ date: "2026-12-14", from: "코디네이터" }])
    knowledge("2026-12-14-bbbbbbbb", "로그인 설정", "후보", [{ date: "2026-12-14", from: "worker wt-login", source: "실측" }])
    knowledge("2026-12-13-cccccccc", "어제 것", "후보", [{ date: "2026-12-13", from: "코디네이터", source: "실측" }])
    const got = await report({ now })
    const items = got["지식 점검"].items
    const yesterdayCounted = localDate(now) === "2026-12-13"
    assert.equal(items[0], `오늘 적힌 지식 후보 ${yesterdayCounted ? 3 : 2}건`)
    assert.ok(items.includes("배포 창 [보류] (2026-12-14-aaaaaaaa)"), items.join("\n"))
    assert.ok(items.includes("로그인 설정 [후보] (2026-12-14-bbbbbbbb)"), items.join("\n"))
    if (!yesterdayCounted) assert.ok(!items.some((line) => line.includes("어제 것")), items.join("\n"))
    assert.deepEqual(items.slice(-2), KNOWLEDGE_TAIL)
    assert.equal(got["지식 점검"].failed, false)
  })

  test("한국 시간 05시이면 06시 경계 전이라 전날 날짜로 적힌 후보도 센다", async () => {
    knowledge("2026-12-13-cccccccc", "전날 것", "후보", [{ date: "2026-12-13", from: "코디네이터", source: "실측" }])
    const got = await report({ now: new Date("2026-12-14T05:00:00+09:00") })
    assert.ok(got["지식 점검"].items.includes("전날 것 [후보] (2026-12-13-cccccccc)"), got["지식 점검"].items.join("\n"))
  })

  test("지식 후보 읽기가 예외를 던지면 확인 실패 줄과 안내 줄이 나오고 묶음은 실패가 아니다", async () => {
    const got = await report({
      knowledge: () => {
        throw new Error("후보 폴더를 읽지 못했다")
      },
    })
    assert.deepEqual(got["지식 점검"], { items: ["확인 실패: 후보 폴더를 읽지 못했다", ...KNOWLEDGE_TAIL], failed: false })
  })

  test("읽지 못한 후보 파일이나 폴더가 있으면 후보 없음으로 내지 않고 확인 실패 줄을 낸다", async () => {
    const dir = pathOf("knowledge", repo)
    const now = new Date("2026-12-14T12:00:00+09:00")
    write(join(dir, "k1.md"), "형식이 아닌 글")
    const broken = (await report({ now }))["지식 점검"]
    assert.deepEqual(broken, { items: [`확인 실패: 지식 후보 파일을 읽지 못했다: ${join(dir, "k1.md")}`, ...KNOWLEDGE_TAIL], failed: false })
    knowledge("2026-12-14-aaaaaaaa", "배포 창", "보류", [{ date: "2026-12-14", from: "코디네이터" }])
    const mixed = (await report({ now }))["지식 점검"].items
    assert.deepEqual(mixed.slice(0, 3), ["오늘 적힌 지식 후보 1건", "배포 창 [보류] (2026-12-14-aaaaaaaa)", `확인 실패: 지식 후보 파일을 읽지 못했다: ${join(dir, "k1.md")}`])
    rmSync(dir, { recursive: true })
    write(dir, "")
    assert.match((await report({ now }))["지식 점검"].items[0], /^확인 실패: .*ENOTDIR/)
  })

  test("from-workers/knowledge 에 옮기지 않은 파일이 있으면 후보 줄 뒤, 출처 꼴 예 앞에 그 절대경로 줄이 나온다", async () => {
    const file = join(pathOf("from-workers", repo), "knowledge", "deploy.md")
    write(file, "배포 절차 메모")
    const got = await report()
    assert.deepEqual(got["지식 점검"], { items: ["오늘 적힌 지식 후보 없음", `옮기지 않은 지식 파일: ${file}`, ...KNOWLEDGE_TAIL], failed: false })
  })

  test("옮김 기록 읽기가 예외를 던지면 옮기지 않은 지식 파일 자리에 확인 실패 줄이 나오고 묶음은 실패가 아니다", async () => {
    const got = await report({
      harvest: () => {
        throw new Error("옮김 기록이 깨졌다")
      },
    })
    assert.deepEqual(got["지식 점검"], { items: ["오늘 적힌 지식 후보 없음", "옮기지 않은 지식 파일: 확인 실패: 옮김 기록이 깨졌다", ...KNOWLEDGE_TAIL], failed: false })
  })
})

const NOW = new Date("2026-12-17T10:00:00+09:00")
const TODAY = "2026-12-17T09:00:00+09:00"
const BEFORE_BOUNDARY = "2026-12-17T05:30:00+09:00"
const YESTERDAY = "2026-12-16T15:00:00+09:00"

function finish(number: number, at: string): void {
  const file = join(pathOf("queue", repo), `finish-${number}.out`)
  write(file, `21:38 PR ${number} 머지됨 abc\nFINISH-DONE\n`)
  const when = new Date(at)
  utimesSync(file, when, when)
}

function stamp(number: number, at: string): void {
  const iso = new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z")
  write(join(join(orchDir(repo), "state"), "merged-at", String(number)), `${iso}\n`)
}

function requestRecord(number: number, title: string, state: string, at: string, historyState = state): void {
  write(join(join(orchDir(repo), "state"), "requests", `R${number}.json`), {
    id: `R${number}`,
    number,
    title,
    state,
    from: { repo, run: null },
    updated_at: at,
    history: [{ at, state: historyState, reason: null, run: null }],
  })
}

function todaySection(now: Date = NOW): ReportSection {
  return withGitTop(
    () => repo,
    () => doneTodaySection(repo, { now }),
  )
}

describe("세션 마무리의 오늘 끝낸 일", () => {
  test("06시 이후에 끝난 보드 항목, 오늘 확인된 머지, 오늘 완료나 실패로 회신한 요청만 순서대로 낸다", () => {
    write(boardFile(), {
      items: [
        { id: "doc-only", title: "문서만 끝냄", status: "done", stepAt: TODAY },
        { id: "still-wait", title: "대기 항목", status: "wait", stepAt: TODAY },
        { id: "doing-item", title: "진행 중", status: "doing", stepAt: TODAY },
        { id: "yesterday-done", title: "어제 끝", status: "done", stepAt: YESTERDAY },
        { id: "no-stamp", title: "시각 없음", status: "done" },
        { id: "bad-stamp", title: "시각 아님", status: "done", stepAt: "어제" },
        { id: "before-boundary", title: "06시 전", status: "done", stepAt: BEFORE_BOUNDARY },
        { id: "fair", title: "여러 PR", status: "done", stepAt: TODAY, "merged-pr": "10, 11, 12" },
        { id: "solo", title: "파일 없는 머지", status: "done", stepAt: TODAY, "merged-pr": 13 },
        { id: "old-merge", title: "어제 머지", status: "done", stepAt: TODAY, "merged-pr": 14 },
        { id: "still", title: "진행 중 머지", status: "wait", stepAt: TODAY, "merged-pr": 15 },
        { id: "restarted", title: "다시 연 마무리", status: "done", stepAt: TODAY, "merged-pr": 16 },
        { id: "boundary", title: "경계 직후", status: "done", stepAt: "2026-12-17T06:30:00+09:00" },
      ],
    })
    stamp(12, TODAY)
    finish(10, YESTERDAY)
    finish(14, YESTERDAY)
    finish(15, TODAY)
    stamp(16, YESTERDAY)
    finish(16, TODAY)
    requestRecord(2, "둘째 요청", "done", TODAY)
    requestRecord(1, "첫째\n요청", "failed", TODAY)
    requestRecord(9, "거절한 요청", "rejected", TODAY)
    requestRecord(4, "어제 요청", "done", YESTERDAY)
    requestRecord(5, "이력 없는 완료", "done", TODAY, "sent")
    write(join(join(orchDir(repo), "state"), "requests", "R6.json"), {
      id: "R6",
      number: 6,
      title: "어제 닫고 오늘 고친 요청",
      state: "done",
      from: { repo, run: null },
      updated_at: TODAY,
      history: [{ at: YESTERDAY, state: "done", reason: null, run: null }],
    })
    const got = todaySection()
    assert.equal(got.failed, false)
    assert.equal(got.title, "오늘 끝낸 일")
    assert.deepEqual(got.items, [
      "doc-only 문서만 끝냄",
      "fair 여러 PR",
      "solo 파일 없는 머지",
      "old-merge 어제 머지",
      "restarted 다시 연 마무리",
      "boundary 경계 직후",
      "#12 여러 PR",
      "#13 파일 없는 머지",
      "REQ1 「첫째 요청」",
      "REQ2 「둘째 요청」",
      "REQ5 「이력 없는 완료」",
    ])
  })

  test("지금이 한국 시간 06시 전이면 그 전날 06시 이후에 끝난 일만 오늘로 본다", () => {
    write(boardFile(), {
      items: [
        { id: "night", title: "새벽 전에 끝남", status: "done", stepAt: "2026-12-17T01:00:00+09:00", "merged-pr": 21 },
        { id: "morning", title: "아침 이후", status: "done", stepAt: "2026-12-17T07:00:00+09:00", "merged-pr": 22 },
      ],
    })
    stamp(21, "2026-12-17T01:00:00+09:00")
    stamp(22, "2026-12-17T07:00:00+09:00")
    requestRecord(7, "새벽 요청", "done", "2026-12-17T01:00:00+09:00")
    requestRecord(8, "아침 요청", "failed", "2026-12-17T07:00:00+09:00")
    const got = todaySection(new Date("2026-12-17T05:00:00+09:00"))
    assert.deepEqual(got.items, ["night 새벽 전에 끝남", "#21 새벽 전에 끝남", "REQ7 「새벽 요청」"])
  })

  test("보드와 머지 큐 폴더를 읽지 못해도 읽은 요청은 남기고 확인 실패를 더하며 실패로 세지 않는다", () => {
    write(boardFile(), "{ 깨진 json")
    write(pathOf("queue", repo), "폴더가 아님")
    requestRecord(3, "남은 요청", "done", TODAY)
    const got = todaySection()
    assert.equal(got.failed, false)
    assert.equal(got.items[0], "REQ3 「남은 요청」")
    assert.match(got.items[1], /^확인 실패: 보드를 읽지 못했다: /)
    assert.equal(got.items[2], "확인 실패: 머지 큐 로그를 읽지 못했다: 머지 큐 폴더가 폴더가 아니다")
    assert.equal(got.items.length, 3)
  })

  test("머지 시각 폴더가 파일이거나 안의 시각을 읽지 못하면 확인 실패를 더하고 실패로 세지 않는다", () => {
    write(join(join(orchDir(repo), "state"), "merged-at"), "폴더가 아님")
    const asFile = todaySection()
    assert.equal(asFile.failed, false)
    assert.deepEqual(asFile.items, ["확인 실패: 머지 시각을 읽지 못했다: 머지 시각 폴더가 폴더가 아니다"])
  })

  test("머지 시각 파일의 내용이 시각이 아니면 그 번호는 빼고 확인 실패를 더한다", () => {
    stamp(12, TODAY)
    write(join(join(orchDir(repo), "state"), "merged-at", "18"), "어제\n")
    const got = todaySection()
    assert.equal(got.failed, false)
    assert.deepEqual(got.items, ["#12", "확인 실패: 머지 시각을 읽지 못했다: 18: 시각이 아니다"])
  })

  test("깨진 요청 기록은 확인 실패로 알리고 나머지 요청은 남긴다", () => {
    requestRecord(3, "남은 요청", "done", TODAY)
    write(join(join(orchDir(repo), "state"), "requests", "R8.json"), "{ 깨진")
    const got = todaySection()
    assert.equal(got.failed, false)
    assert.equal(got.items[0], "REQ3 「남은 요청」")
    assert.match(got.items[1], /^확인 실패: 요청 기록을 읽지 못했다: /)
    assert.equal(got.items.length, 2)
  })

  test("끝낸 일이 없으면 빈 목록이고 gh 를 부르지 않는다", () => {
    let sawGh = false
    const got = withGitTop(
      () => repo,
      () =>
        withRun(
          (argv) => {
            if (basename(argv[0]) === "gh") sawGh = true
            return { code: 0, stdout: "", stderr: "", timedOut: false }
          },
          () => doneTodaySection(repo, { now: NOW }),
        ),
    )
    assert.deepEqual(got, { title: "오늘 끝낸 일", items: [], failed: false })
    assert.equal(sawGh, false)
  })
})
