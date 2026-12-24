// 짧은 출력(ORCH_OUTPUT=short, 곧 `orch cleanup sweep`)에서 검증 워크트리 줄이 빠지지 않는지 본다.
// 스펙: docs/features/repo/verify-worktree/spec.md 의 REQ3, REQ4, DECISION5. 줄 규칙은 scripts/cleanup/steps/output.ts 의 sweepLine 이 소유한다.

import assert from "node:assert/strict"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { exists, fx, git, gone, runSweep } from "../../tests/fixtures/cleanup-sweep.ts"
import { sweepLine } from "./cleanup-sweep.ts"
import { VERIFY_TTL_MS, verifyPath, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"

const HOUR = 60 * 60 * 1000

// 메모리 git 은 커밋과 시각을 담은 reflog, 서브모듈 옵션을 모른다. 그 두 꼴만 여기서 답한다.
// headLog 는 워크트리 경로에서 HEAD 가 거쳐 간 [커밋, 몇 ms 전]으로, 최근 것부터 둔다. 없는 경로는 읽지 못한 것이다
const headLog = new Map<string, [string, number][]>()

beforeEach(() => {
  headLog.clear()
  const git = fx.git
  const run = git.run.bind(git)
  git.run = (args, call) => {
    if (!args.includes("--format=%H %gd"))
      return run(
        args.filter((arg) => arg !== "--ignore-submodules=none"),
        call,
      )
    const log = headLog.get(args[1])
    const lines = (log ?? []).map(([sha, ago]) => `${sha} HEAD@{${Math.floor((Date.now() - ago) / 1000)}}\n`)
    return { code: log ? 0 : 128, stdout: lines.join(""), stderr: "", timedOut: false }
  }
})

// cleanup-sweep-verify.spec.ts 의 같은 이름 도우미와 같다. ageMs 가 null 이면 기록 없이 만든다(옛 워크트리)
function verifyWorktree(name: string, ageMs: number | null): string {
  const path = verifyPath(fx.repo, name)
  git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
  if (ageMs !== null) {
    const sha = git("-C", path, "rev-parse", "HEAD")
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: "sess-1" })
    headLog.set(path, [[sha, ageMs]])
  }
  return path
}

async function shortSweep(args: string[] = []): Promise<string> {
  fx.env.ORCH_OUTPUT = "short"
  return await runSweep(args)
}

function lineOf(out: string, start: string): string {
  const line = out.split("\n").find((one) => one.startsWith(start))
  assert.ok(line, `「${start}」 로 시작하는 줄이 없다:\n${out}`)
  return line
}

describe("sweepLine 의 검증 워크트리 줄", () => {
  const ctx = { path: null }
  const cases: [string, string, string | null][] = [
    ["기록한 검증 워크트리를 지우면 REMOVED 다", "검증 워크트리 삭제 /w/verify-a (기록 a)", "REMOVED /w/verify-a"],
    ["기록한 검증 워크트리의 dry-run 은 WOULD-REMOVE 다", "검증 워크트리를 지울 것 /w/verify-a (기록 a)", "WOULD-REMOVE /w/verify-a"],
    [
      "기록한 검증 워크트리를 남기면 KEPT 와 이유다",
      "남김 검증 워크트리 /w/verify-a (기록 a): 만든 지 6시간이 지나지 않았다(2026-12-07T00:00:00Z)",
      "KEPT /w/verify-a 만든 지 6시간이 지나지 않았다(2026-12-07T00:00:00Z)",
    ],
    ["검증 워크트리의 삭제 실패는 FAILED 가 아니라 남김이다", "남김 검증 워크트리 /w/verify-a (기록 a): 삭제 실패: busy", "KEPT /w/verify-a 삭제 실패: busy"],
    ["PR 전 검증 worker 워크트리를 지우면 REMOVED 다", "검증 워크트리 삭제 /w/v (verify-x.md)", "REMOVED /w/v"],
    ["PR 전 검증 worker 워크트리의 dry-run 은 WOULD-REMOVE 다", "검증 워크트리를 지울 것 /w/v (verify-x.md)", "WOULD-REMOVE /w/v"],
    ["PR 전 검증 worker 워크트리를 건너뛰면 KEPT 다", "건너뜀 검증 워크트리 /w/v (verify-x.md): HEAD 가 원격에 없다", "KEPT /w/v HEAD 가 원격에 없다"],
    ["PR 전 검증 worker 워크트리의 삭제 실패도 남김이다", "건너뜀 검증 워크트리 /w/v (verify-x.md): 삭제 실패: busy", "KEPT /w/v 삭제 실패: busy"],
    ["검증 브랜치를 지우면 REMOVED branch 다", "검증 브랜치 삭제 verify/x", "REMOVED branch:verify/x"],
    ["검증 브랜치를 남기면 KEPT branch 다", "검증 브랜치 남김 verify/x: 원격에 없는 커밋이 있다", "KEPT branch:verify/x 원격에 없는 커밋이 있다"],
    ["검증 브랜치 삭제가 실패해도 남김이다", "검증 브랜치 남김 verify/x: 삭제 실패 (locked)", "KEPT branch:verify/x 삭제 실패 (locked)"],
    [
      "기록 없는 옛 검증 워크트리는 경로와 함께 KEPT 로 알린다",
      "옛 검증 워크트리 /w/verify-old: 생성 기록이 없어 지우지 않는다. 쓰지 않는 것을 확인했으면 git worktree remove 로 지운다",
      "KEPT /w/verify-old 옛 검증 워크트리: 생성 기록이 없어 지우지 않는다. 쓰지 않는 것을 확인했으면 git worktree remove 로 지운다",
    ],
    ["워크트리가 사라진 기록을 지우면 REMOVED verify-record 다", "검증 워크트리 기록 정리 a: 워크트리가 없다", "REMOVED verify-record:a"],
    ["워크트리가 사라진 기록의 dry-run 은 WOULD-REMOVE verify-record 다", "검증 워크트리 기록을 지울 것 a", "WOULD-REMOVE verify-record:a"],
  ]
  for (const [name, line, want] of cases) {
    test(name, () => assert.equal(sweepLine(line, ctx), want))
  }

  test("리뷰 워크트리 줄은 그대로 읽는다", async () => {
    assert.equal(sweepLine("건너뜀 리뷰 워크트리 /w/r (#3): gh 조회 실패 (x)", ctx), "KEPT /w/r gh 조회 실패 (x)")
    assert.equal(sweepLine("리뷰 워크트리 삭제 /w/r (#3)", ctx), "REMOVED /w/r")
    assert.equal(sweepLine("리뷰 워크트리를 지울 것 /w/r (#3)", ctx), "WOULD-REMOVE /w/r")
  })
})

describe("orch cleanup sweep 의 짧은 출력", () => {
  test("기록한 검증 워크트리를 지우면 REMOVED 줄이 나오고 끝줄이 그 수를 센다", async () => {
    const path = verifyWorktree("old", VERIFY_TTL_MS + HOUR)
    const out = await shortSweep(["--apply"])
    gone(path, out)
    lineOf(out, `REMOVED ${path}`)
    assert.match(lineOf(out, "SWEEP "), /^SWEEP [1-9]\d* /, out)
  })

  test("dry-run 은 WOULD-REMOVE 줄이 나오고 끝줄이 그 수를 센다", async () => {
    const path = verifyWorktree("dry", VERIFY_TTL_MS + HOUR)
    const out = await shortSweep()
    exists(path, out)
    lineOf(out, `WOULD-REMOVE ${path}`)
    assert.match(lineOf(out, "SWEEP-DRY "), /^SWEEP-DRY [1-9]\d* /, out)
  })

  test("6시간이 지나지 않은 검증 워크트리는 KEPT 와 이유로 나온다", async () => {
    const path = verifyWorktree("fresh", HOUR / 2)
    const out = await shortSweep(["--apply"])
    exists(path, out)
    assert.match(lineOf(out, `KEPT ${path} `), /6시간이 지나지 않았다/)
    const kept = out.split("\n").filter((one) => one.startsWith("KEPT ")).length
    assert.equal(lineOf(out, "SWEEP ").split(" ")[2], String(kept), `끝줄의 남긴 수가 KEPT 줄 수와 다르다:\n${out}`)
  })

  test("워크트리가 사라진 기록을 지우면 REMOVED verify-record 줄이 나온다", async () => {
    const path = verifyWorktree("vanished", HOUR / 2)
    git("-C", fx.repo, "worktree", "remove", "--force", path)
    const out = await shortSweep(["--apply"])
    lineOf(out, "REMOVED verify-record:vanished")
  })

  test("기록 없는 옛 검증 워크트리는 경로가 KEPT 줄로 나온다", async () => {
    const path = verifyWorktree("legacy", null)
    const out = await shortSweep(["--apply"])
    exists(path, out)
    assert.match(lineOf(out, `KEPT ${path} `), /옛 검증 워크트리/)
  })
})
