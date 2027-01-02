// 보드 사진 명령(scripts/docs/render-board-shots.ts)의 판단 테스트. Claude Code 와 Chrome 은 띄우지 않는다.

import assert from "node:assert/strict"
import type { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, readFileSync, statSync } from "node:fs"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { autoMergeOn } from "../../skills/orch/scripts/lib/board-queries/board-merge-queue.ts"
import { readBoardVerifications } from "../../skills/orch/scripts/lib/board-queries/board-verifications.ts"
import { summaryOf } from "../../skills/orch/scripts/lib/board-queries/board-refresh-view.ts"
import { refreshLine } from "../../extensions/work-board/hooks/refresh-line.js"
import { withRun } from "../../skills/orch/scripts/lib/proc.ts"
import { repoGit } from "../../skills/orch/tests/helpers/repo-git.ts"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { useSpawn } from "../lib/spawn.ts"
import { capture, demoEnv } from "./board-shot/capture.ts"
import { demoData, type Scene, writeDemo } from "./board-shot/demo.ts"
import { SYNC_SCENES } from "./board-shot/demo-sync.ts"
import { cellWidth, completePng, cropOf, draw } from "./board-shot/draw.ts"
import { respond } from "./board-shot/fake-cli.ts"
import { main } from "./render-board-shots.ts"

const NOW = new Date("2026-12-23T05:00:00Z")
// 저장소 위치만 답하고 다른 명령은 실패로 끝낸다
const gitPlace = repoGit((argv) => {
  throw new Error(`예시 저장소의 위치 말고 다른 명령을 불렀다: ${argv.join(" ")}`)
})
const SCENES: Scene[] = ["overview", "progress", "full", "look-ask", "look-none", "look-stuck", ...SYNC_SCENES]

test("예시 데이터의 주소는 모두 예시 저장소와 example.com 이고 메일 주소와 홈 폴더 경로가 없다", () => {
  for (const scene of SCENES) {
    const text = JSON.stringify(demoData(scene, NOW, 1))
    for (const [url] of text.matchAll(/https?:\/\/[^"\\\s]+/g)) assert.match(url, /^https:\/\/(github\.com\/example-shop\/shop-api|help\.example\.com)(\/|$)/)
    assert.doesNotMatch(text, /@|\/Users\/|\/home\//)
  }
})

test("비교 장면의 저장소는 자동 머지를 켜지 않았고, 검증을 기다리는 PR 과 통과한 PR 의 기록이 있다", (t) => {
  const before = useSpawn((() => ({ status: 0, stdout: "", stderr: "" })) as never)
  t.after(() => useSpawn(before))
  const demo = withRun(gitPlace, () => writeDemo(join(tempDir("board-shot-", t), "look"), "look-none", 7, "abc1234", NOW))
  const prs = (demoData("look-none", NOW, 7).fixture.prs as { number: number; headRefName: string; headRefOid: string }[]).map(({ number, headRefName, headRefOid }) => ({
    number,
    branch: headRefName,
    head: headRefOid,
  }))
  const found = withRun(gitPlace, () => readBoardVerifications(demo.repo, prs))
  assert.deepEqual([found[431].state, found[421].state, found[427].state], ["wait", "clear", "clear"])
  assert.equal(
    withRun(gitPlace, () => autoMergeOn(demo.repo)),
    false,
  )
  assert.ok(!existsSync(join(demo.repo, ".orch", "state", "queue-turn", "7.json")))
})

test("상태 동기화의 네 장면은 창이 읽는 요약을 남기고, 찍는 때와 상관없이 승인받은 사진과 같은 글을 보인다", (t) => {
  const before = useSpawn((() => ({ status: 0, stdout: "", stderr: "" })) as never)
  t.after(() => useSpawn(before))
  // 한국 시간으로 날짜가 바뀐 직후다. 줄의 시각은 돌리는 컴퓨터의 시간대로 나오므로 글만 비교한다
  const now = new Date("2026-12-27T15:10:00Z")
  const lines = Object.fromEntries(
    SYNC_SCENES.map((scene) => {
      const demo = writeDemo(join(tempDir("board-shot-", t), scene), scene, 7, "abc1234", now)
      const summary = summaryOf(JSON.parse(readFileSync(join(demo.repo, ".orch", "state", "refresh-summary.json"), "utf8")))
      assert.ok(summary, scene)
      assert.equal(summary.success?.slice(0, 10), "2026-12-28", scene)
      return [scene, refreshLine({ summary }, null, Date.parse(summary.at)).replace(/\d\d:\d\d/, "")]
    }),
  )
  assert.deepEqual(lines, {
    "sync-idle": "상태 동기화  · 이슈 3개 닫음 · 확인할 것 2개",
    "sync-running": "상태 동기화  · 이슈 3개 닫음 · 확인할 것 2개",
    "sync-compare": "상태 동기화  · PR 3개 대조 중 · 확인할 것 2개",
    "sync-fail": "동기화하지 못함: GitHub 조회 한도가 모자람 · 마지막 성공 ",
  })
})

test("가짜 orca 는 터미널의 마지막 출력 시각을 지금 기준으로 내고, 예시에 없는 명령은 응답하지 않는다", () => {
  const { fixture } = demoData("overview", NOW, 1)
  const terminals = JSON.parse(respond("orca", ["terminal", "list", "--json"], fixture, 1_000_000) ?? "").result.terminals
  assert.equal(terminals[0].lastOutputAt, 980_000)
  assert.equal(JSON.parse(respond("gh", ["pr", "list"], fixture, 0) ?? "").length, 2)
  assert.equal(respond("gh", ["pr", "merge", "421"], fixture, 0), null)
  assert.equal(respond("orca", ["orchestration", "send"], fixture, 0), null)
})

test("예시 저장소를 만들 때 이 맥의 git 설정을 쓰지 않고, gh, orca, git, curl 을 가짜로 둔다", (t) => {
  const root = join(tempDir("board-shot-", t), "overview")
  const envs: (NodeJS.ProcessEnv | undefined)[] = []
  const before = useSpawn(((_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    envs.push(options.env)
    return { status: 0, stdout: "", stderr: "" }
  }) as never)
  t.after(() => useSpawn(before))
  const demo = writeDemo(root, "overview", 7, "abc1234", NOW)
  assert.ok(envs.length > 0 && envs.every((env) => env?.GIT_CONFIG_GLOBAL === "/dev/null" && env.GIT_CONFIG_NOSYSTEM === "1"))
  for (const tool of ["gh", "orca", "git", "curl"]) assert.ok(statSync(join(demo.bin, tool)).mode & 0o100, tool)
  assert.match(readFileSync(join(demo.bin, "git"), "utf8"), /ls-remote.*abc1234/)
  assert.ok(existsSync(join(demo.repo, ".orch", "state", "queue-turn", "7.json")))
})

test("Claude Code 에는 임시 홈과 가짜 키만 넘기고 이 세션의 환경 변수를 넘기지 않는다", () => {
  const env = demoEnv("/tmp/demo-home", { repo: "/tmp/demo", bin: "/tmp/demo-bin", fixture: "/tmp/fixture.json" })
  assert.equal(env.HOME, "/tmp/demo-home")
  assert.equal(env.PATH?.split(delimiter)[0], "/tmp/demo-bin")
  assert.match(env.ANTHROPIC_API_KEY ?? "", /not-a-real-key/)
  assert.deepEqual(
    Object.keys(env).filter((key) => key.startsWith("ORCA")),
    [],
  )
})

// Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
const starved = (() => {
  const child = Object.assign(new EventEmitter(), { kill: () => false })
  process.nextTick(() => {
    child.emit("error", Object.assign(new Error("spawn demo EMFILE"), { code: "EMFILE" }))
    child.emit("close", -24, null)
  })
  return child
}) as unknown as typeof spawn

for (const [name, first, message] of [
  ["머지 큐 차례로 보일 프로세스를", starved, "머지 큐 차례로 보일 프로세스를 띄우지 못했다: spawn demo EMFILE"],
  ["가상 터미널을", (() => Object.assign(new EventEmitter(), { pid: 7, kill: () => true })) as unknown as typeof spawn, "Claude Code 가 화면을 찍기 전에 끝났다: spawn demo EMFILE"],
] as const) {
  test(`파일을 더 열 수 없어 ${name} 띄우지 못하면(EMFILE) 이유와 함께 거절한다`, async (t) => {
    const before = useSpawn((() => ({ status: 0, stdout: "abc1234\n", stderr: "" })) as never)
    t.after(() => useSpawn(before))
    const starts = [first, starved]
    const start = ((...args: Parameters<typeof spawn>) => (starts.shift() ?? assert.fail("더 띄웠다"))(...args)) as typeof spawn
    await assert.rejects(capture(tempDir("board-shot-", t), "overview", "/plugin", "claude", { cols: 174, rows: 90 }, start), { message })
  })
}

// 왼쪽 네 칸은 대화이고 첫 세로줄 뒤가 보드 창이다
const SCREEN = [
  "대화│╭──────────────╮",
  "    ││ 지금 볼 것   │",
  "    │╰──────────────╯",
  "    │진행 중 2 · 열린 PR 2 · 클라우드 0",
  "    │ 전체 진행률 6/11",
  "    │╭──────────────╮",
  "    ││ 진행 중  2   │",
  "    ││ ▶ 주문 작업 중 터미널 이동│",
  "    │╰──────────────╯",
  "    │s: 오늘 시작 a: 작성자: 전체",
  "    │",
]

test("창 전체 사진은 지금 볼 것 상자부터 단축키 줄까지, 진행 중 사진은 그 상자의 위 테두리부터 아래 테두리까지 자른다", () => {
  assert.equal(cellWidth("대화 ab"), 7)
  assert.deepEqual(cropOf(SCREEN, "overview"), { top: 0, end: 9, left: 5, right: 21 })
  assert.deepEqual(cropOf(SCREEN, "progress"), { top: 5, end: 8, left: 5, right: 21 })
})

test("보드가 뜨지 않았거나 상자가 화면 밖으로 잘렸으면 사진을 쓰지 않고 이유를 낸다", () => {
  assert.throws(() => cropOf(["대화만 있다"], "overview"), /진행 중 칸이 없다/)
  assert.throws(() => cropOf(SCREEN.slice(0, 8), "overview"), /잘렸다/)
  assert.throws(() => cropOf(SCREEN.slice(0, 9), "overview"), /단축키 줄이 화면 밖으로 잘렸다/)
  assert.throws(
    () =>
      cropOf(
        SCREEN.filter((line) => !line.includes("작업 중")),
        "overview",
      ),
    /조회를 마치기 전/,
  )
})

test("비교 사진은 기본으로 작업 중 표시를 기다리고 오류 장면은 지정한 오류 문구를 기다린다", () => {
  const error = "결정 필요 확인 불가"
  const failed = ["대화│", "    │결정 필요 확인 불가", "    │답변 기록 한도 초과", "    │"]
  for (const scene of ["full", "look-ask"] as const) {
    assert.equal(cropOf(SCREEN, scene).end, 9)
    assert.throws(() => cropOf(failed, scene), /조회를 마치기 전/)
    assert.deepEqual(cropOf(failed, scene, error), { top: 1, end: 2, left: 5, right: 24 })
    assert.throws(() => cropOf(SCREEN, scene, error), /결정 필요 확인 불가/)
  }
})

test("대기 시간이 끝나도 보드가 조회 중이면 대화에 오류 문구가 있어도 찍지 않는다", () => {
  const loading = ["결정 필요 확인 불가│조회 중"]
  assert.throws(() => cropOf(loading, "full"), /조회를 마치기 전/)
  assert.throws(() => cropOf(loading, "full", "결정 필요 확인 불가"), /결정 필요 확인 불가/)
})

test("대기 시간이 지난 화면에 지정한 오류가 없으면 촬영 명령을 내리지 않고 사진도 쓰지 않는다", async (t) => {
  const base = tempDir("board-timeout-", t)
  const output = join(base, "full.png")
  const browser = async (_chrome: string, args: string[]) => {
    assert.ok(args.includes("--dump-dom"))
    const dump = Buffer.from(JSON.stringify({ font: true, lines: ["대화│조회 중"] })).toString("base64")
    return `<pre id="dump" hidden="">${dump}</pre>`
  }
  await assert.rejects(draw(base, "full", Buffer.alloc(0), { cols: 174, rows: 90 }, "chrome", output, "결정 필요 확인 불가", browser), /대기 시간이 끝났지만.*결정 필요 확인 불가/)
  assert.equal(existsSync(output), false)
})

test("Chrome 이 쓰다 만 사진이나 크기가 다른 사진은 받지 않는다", () => {
  const png = Buffer.alloc(64)
  png.write("PNG", 1, "latin1")
  png.writeUInt32BE(20, 16)
  png.writeUInt32BE(10, 20)
  png.write("IEND", 56, "latin1")
  assert.ok(completePng(png, 20, 10))
  assert.ok(!completePng(png, 20, 12))
  assert.ok(!completePng(png.subarray(0, 60), 20, 10))
  assert.ok(!completePng(Buffer.alloc(0), 20, 10))
})

test("문서 사진 자리에 좁은 창을 쓰려 하거나 claude, Chrome 이 없으면 찍기 전에 2 로 끝난다", async () => {
  const run = async (argv: string[]) => {
    // 사용법 오류는 첫 await 앞에서 쓰므로 동기 구간의 출력만 모은다
    let done: Promise<number> = Promise.resolve(-1)
    const { stderr } = captureOutput(() => {
      done = main(argv)
    })
    return { code: await done, text: stderr }
  }
  for (const [argv, reason] of [
    [["--cols", "120"], /--out/],
    [["--look"], /--out/],
    [["--ready-text", "오류", "--out", "/tmp/x"], /--full 또는 --look/],
    [["--full", "--out", "/tmp/x", "--ready-text", "  "], /빈 문구/],
    [["--look", "--full", "--out", "/tmp/x"], /하나만/],
    [["--sync", "--look", "--out", "/tmp/x"], /하나만/],
    [["--sync"], /--out/],
    [["--cols", "20", "--out", "/tmp/x"], /100 이상/],
    [["--out", "", "--claude", "/없는/claude"], /--out 에 폴더/],
    [["--claude", "/없는/claude"], /claude 실행 파일/],
    [["--claude", process.execPath, "--chrome", "/없는/chrome"], /Chrome/],
  ] as const) {
    const got = await run([...argv])
    assert.equal(got.code, 2)
    assert.match(got.text, reason)
  }
})
