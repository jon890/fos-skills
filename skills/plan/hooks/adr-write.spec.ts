// 작성 훅 adr-write.ts 에 훅 입력을 그대로 넣어, 켠 저장소의 ADR 에만 안내와 위반이 나오는지 본다.
// 프로세스를 띄우지 않는다. git 은 helpers.ts 의 git 메모리 가짜가 받는다. 남길 조건은 표본 문서를 넘긴다.
// 실제 adr-rules.md 에서 절을 읽는지는 scripts/docs/adr-docs-contract.spec.ts 가 본다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { git, tempDir, write } from "../tests/helpers.ts"
import { runHook } from "./adr-write.ts"

const OVERLAY = ".claude/plan-overlay.md"
const overlay = (...rows: string[]) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows.map((row) => `| ${row} |\n`).join("")}`
const ON = "ADR 작성 안내 | 한다"
const REST = "- **맥락**: 본문\n- **대안 기각**: 본문\n- **감당할 것**: 본문\n"
const adr = (id: string, rest = REST) => `# ${id}: 큐를 고른다\n\n- **status**: \`accepted\`\n- **decision-type**: \`architecture\`\n- **결정**: 큐를 쓴다\n${rest}`
const NEW = "docs/adr/002-b.md"

function setup(rows: string[] | null, files: Record<string, string> = {}) {
  const root = tempDir("adr-write-")
  const state = tempDir("adr-write-state-")
  const rules = write(join(state, "rules.md"), "# ADR 규칙\n\n## 남길 조건\n\n1. 되돌리기 어렵다. [표](a.md)\n\n## 다음 절\n\n다음 글\n")
  git(root, "init", "-q", "-b", "main")
  if (rows) write(join(root, OVERLAY), overlay(...rows))
  write(join(root, "docs/adr/001-a.md"), adr("ADR-001"))
  for (const [path, text] of Object.entries(files)) write(join(root, path), text)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "init")
  git(root, "checkout", "-q", "-b", "feature")

  // 파일을 쓰고, Claude Code 가 그 뒤에 보내는 입력으로 훅을 부른다. 안내가 없으면 null 이다
  const edit = async (path: string, text: string, session = "s1", tool = "Write"): Promise<string | null> => {
    const file = write(join(root, path), text)
    const input = { session_id: session, cwd: root, hook_event_name: "PostToolUse", tool_name: tool, tool_input: { file_path: file }, tool_response: { filePath: file } }
    const out = await runHook(JSON.stringify(input), { rules, shownDir: join(state, "shown") })
    if (out === "") return null
    const { hookSpecificOutput } = JSON.parse(out)
    assert.equal(hookSpecificOutput.hookEventName, "PostToolUse")
    return hookSpecificOutput.additionalContext
  }
  return { root, rules, edit }
}

describe("일하지 않는 자리", () => {
  test("켜지 않은 저장소와 오버레이가 없는 저장소에서는 형식이 틀린 새 ADR 에도 말하지 않는다", async () => {
    for (const rows of [null, [], ["ADR 작성 안내 | 하지 않는다"], ["ADR 작성 안내 | 켠다"], ["ADR 작성 안내 | "]]) {
      assert.equal(await setup(rows).edit(NEW, "# ADR-002: 나\n"), null, String(rows))
    }
  })

  test("코드 블록 안에 적은 값은 켠 것이 아니다", async () => {
    const s = setup(null, { [OVERLAY]: `\`\`\`md\n${overlay(ON)}\`\`\`\n` })
    assert.equal(await s.edit(NEW, adr("ADR-002")), null)
  })

  test("ADR 폴더 밖의 파일, ADR 이 아닌 이름, 다른 확장자에는 말하지 않는다", async () => {
    const s = setup([ON])
    for (const path of ["docs/notes/002-b.md", "002-b.md", "docs/adr/README.md", "docs/adr/002-b.ts", "docs/adr2/002-b.md"]) {
      assert.equal(await s.edit(path, "# ADR-002: 나\n\n[깨짐](none.md)\n"), null, path)
    }
  })

  test("읽지 못하는 입력, 없는 파일, git 밖, 기준 브랜치가 없는 저장소에서는 조용히 끝난다", async () => {
    for (const input of ["", "글", "null", "[]", "{}", JSON.stringify({ tool_input: { file_path: "/none/docs/adr/001-a.md" } })]) assert.equal(await runHook(input), "", input)
    const outside = tempDir("adr-write-out-")
    write(join(outside, OVERLAY), overlay(ON))
    const file = write(join(outside, NEW), "# ADR-002: 나\n")
    assert.equal(await runHook(JSON.stringify({ session_id: "s", tool_input: { file_path: file } })), "")
    const s = setup([ON])
    git(s.root, "branch", "-D", "main")
    assert.equal(await s.edit(NEW, "# ADR-002: 나\n"), null)
  })

  test("오버레이의 다른 값이 틀려 검사기가 실행하지 못하면 조용히 끝난다", async () => {
    assert.equal(await setup([ON, "ADR 색인 생성 | 글쎄"]).edit(NEW, "# ADR-002: 나\n"), null)
  })
})

describe("새 ADR", () => {
  test("남길 조건을 보이고 같은 세션의 두 번째 편집에는 다시 보이지 않는다", async () => {
    const s = setup([ON])
    const first = (await s.edit(NEW, adr("ADR-002"))) ?? ""
    assert.match(first, /^새 ADR 작성 안내: docs\/adr\/002-b\.md /)
    assert.match(first, /1\. 되돌리기 어렵다\. 표$/)
    assert.doesNotMatch(first, /다음 글|도메인 규칙 자리|ADR 검사/)
    assert.equal(await s.edit(NEW, `${adr("ADR-002")}\n글\n`, "s1", "Edit"), null)
    // 다른 파일과 다른 세션에는 다시 보인다
    assert.match((await s.edit("docs/adr/003-c.md", adr("ADR-003"))) ?? "", /새 ADR 작성 안내/)
    assert.match((await s.edit(NEW, adr("ADR-002"), "s2")) ?? "", /새 ADR 작성 안내/)
  })

  test("이 브랜치에서 커밋한 뒤에도 기준 브랜치에 없으면 새 ADR 이다", async () => {
    const s = setup([ON])
    write(join(s.root, NEW), adr("ADR-002"))
    git(s.root, "add", "-A")
    git(s.root, "commit", "-qm", "adr")
    assert.match((await s.edit(NEW, `${adr("ADR-002")}\n글\n`, "s1", "Edit")) ?? "", /새 ADR 작성 안내/)
  })

  test("형식 위반과 경고는 그 파일의 것만, 고칠 때까지 보인다", async () => {
    const s = setup([ON], { "README.md": "[깨짐](none.md)\n", "docs/adr/004-d.md": "# ADR-004: 라\n\n[깨짐](none.md)\n" })
    const bad = "# ADR-002: 예약의 운영 정책을 정한다\n\n- **status**: `accepted`\n\n[깨짐](none.md)\n"
    const first = (await s.edit(NEW, bad)) ?? ""
    assert.match(first, /새 ADR 작성 안내/)
    const second = (await s.edit(NEW, bad)) ?? ""
    assert.match(second, /^ADR 검사: /)
    for (const code of [/^docs\/adr\/002-b\.md:5: BROKEN_LINK none\.md$/m, /FORM_ADR/, /^경고: docs\/adr\/002-b\.md:1: ADR_NOT_RECORD/m, /ADR_TYPE_MISSING/]) assert.match(second, code)
    assert.doesNotMatch(second, /README|004-d/)
  })

  test("도메인 규칙 자리를 적었으면 그 값을 먼저 보인다", async () => {
    const text = (await setup([ON, '도메인 규칙 자리 | 기능 README 의 "정한 규칙" 절']).edit(NEW, adr("ADR-002"))) ?? ""
    assert.match(text, /도메인 규칙 자리: 기능 README 의 "정한 규칙" 절\./)
    assert.ok(text.indexOf("도메인 규칙 자리") < text.indexOf("되돌리기 어렵다"))
  })

  test("오버레이의 ADR 폴더를 따르고, 대체된 ADR 에는 안내하지 않는다", async () => {
    const s = setup([ON, "ADR 폴더 | `modules/*/docs/adr`"])
    assert.match((await s.edit("modules/api/docs/adr/001-x.md", adr("ADR-001"))) ?? "", /새 ADR 작성 안내/)
    assert.equal(await s.edit(NEW, adr("ADR-002")), null)
    const old = adr("ADR-002").replace("accepted", "superseded")
    assert.equal(await s.edit("modules/api/docs/adr/superseded/002-y.md", old), null)
  })
})

describe("이미 있던 ADR", () => {
  test("안내하지 않고, 이번에 더한 위반만 보인다. 임시 워크트리를 만들지 않는다", async () => {
    const before = "# ADR-005: 마\n\n- **status**: `accepted`\n\n[옛](old.md)\n"
    const s = setup([ON], { "docs/adr/005-e.md": before })
    assert.equal(await s.edit("docs/adr/005-e.md", `${before}\n글\n`, "s1", "Edit"), null)
    const text = (await s.edit("docs/adr/005-e.md", `${before}\n[새](new.md)\n`, "s1", "Edit")) ?? ""
    assert.match(text, /^ADR 검사: /)
    assert.match(text, /BROKEN_LINK new\.md/)
    assert.doesNotMatch(text, /old\.md|작성 안내/)
    assert.equal(git(s.root, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1)
  })

  test("개정 방식을 정했으면 새로 쌓은 개정 줄을 보인다", async () => {
    const before = `${adr("ADR-005")}- **개정 2026-01-02**: 옛 줄\n`
    const s = setup([ON, "ADR 개정 방식 | 본문을 고친다"], { "docs/adr/005-e.md": before })
    const text = (await s.edit("docs/adr/005-e.md", `${before}- **개정 2026-02-03(사용자 결정)**: 새 줄\n`, "s1", "Edit")) ?? ""
    assert.match(text, /docs\/adr\/005-e\.md:10: ADR_REVISION .*2026-02-03/)
    assert.doesNotMatch(text, /2026-01-02/)
  })
})

test("검사기는 볼 ADR 일 때만 읽는다. 위쪽 import 는 가벼운 두 파일뿐이다", () => {
  const source = readFileSync(join(import.meta.dirname, "adr-write.ts"), "utf8")
  const own = [...source.matchAll(/^import .* from "(\.[^"]+)"$/gm)].map((m) => m[1])
  assert.deepEqual(own, ["../scripts/adr-paths.ts", "../scripts/kit/is-main.ts"])
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "../scripts/adr-paths.ts"), "utf8"), /^import /m)
})
