import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
const root = fileURLToPath(new URL("../../../../", import.meta.url))

function sources(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "tests" ? [] : sources(join(dir, e.name))) : /\.(ts|js)$/.test(e.name) && !e.name.endsWith(".spec.ts") ? [join(dir, e.name)] : [],
  )
}

const code = (line: string) => !line.trimStart().startsWith("//")

// approved 는 어디서든 센다. revise 는 동작 이름이고 declined 는 큐의 status 로도 쓰므로 state 가 있는 줄만 센다.
function stateLiterals(source: string): number[] {
  return source.split("\n").flatMap((line, i) => (code(line) && (/['"]approved['"]/.test(line) || /\bstate\b['"]?\]?\s*[:=].*['"](?:revise|declined)['"]/.test(line)) ? [i + 1] : []))
}

const read = (path: string) => readFileSync(join(root, path), "utf8")
const lines = (path: string) => read(path).split("\n").filter(code).join("\n")
const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length
test("승인 상태 문자열은 core 밖에서 만들지 않는다", () => {
  const problems: string[] = []
  for (const dir of ["skills/orch/scripts", "skills/orch/hooks", "extensions/work-board/bin", "extensions/work-board/hooks"]) {
    for (const file of sources(join(root, dir))) {
      // 상태의 저장 형식은 core/approvals.schema.ts 가 정의한다
      if (file.endsWith("/core/approvals.ts") || file.endsWith("/core/approvals.schema.ts")) continue
      for (const line of stateLiterals(readFileSync(file, "utf8"))) problems.push(`${file}:${line}`)
    }
  }
  assert.deepEqual(problems, [])
})
test("조건식·대괄호·변수 초기화로 만든 승인 상태도 잡는다", () => {
  for (const source of [
    "state: action === 'approve' ? 'approved' : 'revise'",
    "entry['state'] = 'approved'",
    "const next = 'approved'; const entry = { state: next }",
    "entry.state = 'revise'",
    "entry.state = 'declined'",
  ])
    assert.deepEqual(stateLiterals(source), [1])
  assert.deepEqual(stateLiterals("// state: 'approved'\nconst state = fromCore()"), [])
})
test("동작 이름 revise 는 상태로 세지 않는다", () => {
  for (const source of ["await pressApproval($, entry, 'revise', value)", "action === 'revise' ? subject : other", "const action = 'approve'"]) assert.deepEqual(stateLiterals(source), [])
})
test("승인 기록을 쓰는 길은 한 줄기다: applyPress → recordPress → bin/approvals.ts press → register.js 의 pressApproval", () => {
  const callers = (name: string) =>
    ["skills/orch/scripts", "skills/orch/hooks", "extensions/work-board/bin", "extensions/work-board/hooks"]
      .flatMap((dir) => sources(join(root, dir)))
      .filter((file) => !file.endsWith("/core/approvals.ts") && new RegExp(`\\b${name}\\(`).test(lines(file.slice(root.length))))
      .map((file) => file.slice(root.length))
  assert.deepEqual(callers("applyPress"), ["skills/orch/scripts/lib/board/approvals.ts"])
  assert.deepEqual(
    callers("recordPress").filter((file) => !file.endsWith("lib/board/approvals.ts")),
    ["extensions/work-board/bin/approvals.ts"],
  )
  const register = lines("extensions/work-board/hooks/register.js")
  assert.equal(count(register, /["']press["'],\s*entry\.id/g), 1, "register.js 에서 press 동작을 부르는 인자를 만드는 곳은 approvalArgv 하나다")
  assert.equal(count(register, /\bapprovalArgv\(/g), 2, "approvalArgv 는 정의 하나와 호출 하나(pressApproval)다")
  const body = register.slice(register.indexOf("async function pressApproval"))
  assert.ok(body.slice(0, body.indexOf("\n}\n")).includes("approvalArgv("), "호출은 pressApproval 안에 있다")
  // 사람이 누른 이벤트 처리(onPress, onSubmit 의 처리 함수)만 pressApproval 을 부른다
  assert.equal(count(register, /\bpressApproval\(/g), 4, "pressApproval 은 정의와 승인, 수정 제출, 거절 제출에서만 쓴다")
  assert.match(register, /onSubmit:\s*\(value, event\)\s*=>\s*\{\s*if \(value\.trim\(\)\)\s+void pressApproval\(/, "수정 요청은 글을 제출할 때 보낸다")
  assert.match(register, /onSubmit:\s*\(value, event\)\s*=>\s*\{\s*void pressApproval\(\$, entry, ["']decline["'], value,/, "거절 폼은 이유가 비어도 제출할 수 있다")
  const approve = register.slice(register.indexOf("async function approveApproval"))
  assert.ok(approve.slice(0, approve.indexOf("\n}\n")).includes("pressApproval("), "approve 호출은 approveApproval 안에 있다")
  assert.equal(count(register, /\bapproveApproval\(/g), 2, "approveApproval 은 정의 하나와 버튼 onPress 하나에서만 쓴다")
  assert.ok(/onPress:\s*\(event\)\s*=>\s*\{\s*void approveApproval\(/.test(register), "approveApproval 은 버튼 onPress 안에서 부른다")
  assert.ok(!register.includes("$.fs.write"), "창은 승인 파일을 직접 쓰지 않는다")
})
test("orch 명령 표에 사람이 누르는 승인, 수정 요청, 거절이 없다", () => {
  const table = lines("skills/orch/scripts/lib/commands.ts")
  assert.ok(!/verb: ["']approval (?:press|approve|revise|decline)["']/.test(table))
  assert.ok(!/board-approval\.ts["'], prepend: \[["'](?:press|approve|revise|decline)["']\]/.test(table))
})

test("보드는 orch 공개 함수로 승인 대기와 머지 큐를 읽는다", () => {
  const board = "extensions/work-board/"
  for (const file of sources(join(root, board))) {
    const rel = file.slice(root.length)
    const source = lines(rel)
    assert.doesNotMatch(source, /scripts\/(?:core|lib)\/approvals\.ts|approvals\.json|queue-turn|auto-merge\.json|AUTO-MERGE-WAIT/, rel)
  }
  assert.match(lines(board + "hooks/register.js"), /import \{ boardApprovalReader \} from .*\/board-queries\/board-approval-view\.ts/)
  assert.match(lines(board + "bin/approvals.ts"), /import \{ .*recordPress.* \} from .*\/board-queries\/board-approvals\.ts/)
  assert.match(lines(board + "bin/merge-queue.ts"), /import \{ readBoardMergeQueue \} from .*\/board-queries\/board-merge-queue\.ts/)
})
