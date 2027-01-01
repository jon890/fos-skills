// 공통 규칙, 저장소 값, 저장소 파일을 합치는 규칙을 본다. 저장소는 git 메모리 가짜이고 프로세스를 띄우지 않는다.
// 스펙: docs/features/orch/common-rules-from-skill/spec.md 의 REQ1, REQ3, REQ8, REQ9.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { COMMON_VALUES } from "../../core/config-keys.ts"
import { knownPath, problems } from "../../core/config-schema.ts"
import { withRun } from "../proc.ts"
import { commonTemplate, compose, keptOriginal, ownMark, readCommonDocument, type SlotValues } from "./common-document.ts"
import { RETIRED_RULES, RULE_NAMES, topItems } from "./common-rules.ts"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const template = commonTemplate()
const VALUES: SlotValues = {
  REPO: "/repo",
  BASE: "main",
  VERIFY_CMD: "npm test",
  FORMAT_CMD: "npm run fmt",
  READ_FIRST: "`README.md`",
  COMMIT_FORMAT: "`feat: 제목`",
  PR_FORMAT: "PR 템플릿",
  DESIGN_DIR: "docs/design/",
  REMOTE_ACCESS_RULE: "서버에는 접속하지 않는다.",
}
const build = (own: string | null, values: SlotValues = VALUES, applies?: (name: string) => boolean) => compose({ template, own, values, repo: "/repo", applies: applies ?? (() => true) })
const count = (text: string, part: string) => text.split(part).length - 1

function repo(config: unknown, files: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "common-document-")))
  made.push(dir)
  const git = new MemoryGit()
  assert.equal(git.run(["init", "-q", "-b", "main", dir], { cwd: dir }).code, 0)
  mkdirSync(join(dir, ".orch", "specs"), { recursive: true })
  writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify(config))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  const read = (opts: { file?: string } = {}) =>
    withRun(
      (argv, opt) => git.run(argv.slice(1), { cwd: opt.cwd }),
      () => readCommonDocument(dir, { ...opts, template }),
    )
  return { dir, read, file: join(dir, ".orch", "specs", "spec-common.md") }
}

const FULL = { finish: { base_branch: "main" }, worker: { common: { verify_command: "npm test", format_command: false } } }

test("틀의 모든 최상위 항목에 이름이 있고 이름 표와 같다", () => {
  const names = topItems(template).map((item) => item.name)
  assert.deepEqual(
    names.filter((name) => name === null),
    [],
  )
  assert.deepEqual([...names].sort(), [...RULE_NAMES].sort())
  for (const name of Object.keys(RETIRED_RULES)) assert.ok(!RULE_NAMES.includes(name), name)
})

test("합친 문서에 공통 규칙, 저장소 값, 고유 규칙이 있고 칸과 작성자용 주석이 남지 않는다", () => {
  const done = build(`${ownMark()}\n\n- 이 저장소만의 규칙\n`)
  assert.deepEqual([done.errors, done.missing, done.warnings], [[], [], []])
  for (const part of ["orch-rule: ready-status", "검증 명령(`npm test`)", "`origin/main`", "## 이 저장소의 규칙\n\n- 이 저장소만의 규칙"]) assert.ok(done.text.includes(part), part)
  assert.doesNotMatch(done.text, /\{\{[A-Z_]+\}\}|orch-common|공통 규칙의 원본이다/)
})

test("이름을 적은 공통 규칙은 저장소 문장만 한 번 나오고 틀의 자리와 번호를 따른다", () => {
  const done = build(`${ownMark()}\n- 저장소 방식으로 검증한다. <!-- orch-rule: finish-verify keep -->\n  - 저장소 하위 줄\n- 고유 규칙\n`)
  assert.deepEqual(done.errors, [])
  assert.ok(done.text.includes("1. 저장소 방식으로 검증한다. <!-- orch-rule: finish-verify -->\n  - 저장소 하위 줄\n2. "))
  assert.equal(count(done.text, "orch-rule: finish-verify "), 1)
  assert.ok(!done.text.includes("검증 명령을 돌려 통과를 확인한다"))
  assert.equal(count(done.text, "저장소 방식으로 검증한다"), 1)
})

test("합친 지시서에는 목표에 따른 범위와 회귀 테스트 확인을 한 번씩 적고 저장소의 범위 규칙을 우선한다", () => {
  const standard = build(null)
  assert.equal(count(standard.text, "orch-rule: spec-scope "), 1)
  assert.equal(count(standard.text, "orch-rule: regression-test "), 1)
  assert.match(standard.text, /작업 범위는 지시서의 목표와 할 일이 정한다/)
  assert.doesNotMatch(standard.text, /지시서 범위를 넘는 변경|지시서 범위 밖의 파일은 고치지 않는다/)
  const done = build(`${ownMark()}\n- 이 저장소의 범위 기준을 따른다. <!-- orch-rule: spec-scope -->\n`)
  assert.equal(count(done.text, "orch-rule: spec-scope "), 1)
  assert.match(done.text, /이 저장소의 범위 기준을 따른다/)
  assert.doesNotMatch(done.text, /작업 범위는 지시서의 목표와 할 일이 정한다/)
})

test("조건에 맞지 않는 규칙은 빼고, 저장소가 바꿔 쓴 규칙은 조건과 관계없이 넣는다", () => {
  const never = (name: string) => name !== "migration"
  assert.ok(!build(null, VALUES, never).text.includes("orch-rule: migration"))
  assert.ok(build(`${ownMark()}\n- 번호는 우리가 정한다 <!-- orch-rule: migration -->\n`, VALUES, never).text.includes("번호는 우리가 정한다"))
})

for (const [label, body, want] of [
  ["모르는 이름", "- 규칙 <!-- orch-rule: no-such-rule -->", /^2줄: 공통 규칙에 없는 이름이다: no-such-rule$/],
  ["같은 이름 둘", "- 하나 <!-- orch-rule: verify -->\n- 둘 <!-- orch-rule: verify -->", /둘 이상 있다: 2, 3줄/],
  ["한 항목에 이름 둘", "- 하나 <!-- orch-rule: verify -->\n  - 둘 <!-- orch-rule: secrets -->", /한 항목에 규칙 이름이 둘 이상/],
  ["하위 줄에만 있는 이름", "- 부모\n  - 아래 <!-- orch-rule: verify -->", /^3줄: .*하위 줄에만 있다/],
  ["목록 밖의 이름", "문장 <!-- orch-rule: verify -->", /최상위 목록 항목에 있지 않다/],
] as const)
  test(`${label}을 적으면 이름과 줄을 알리고 합치지 않는다`, () => {
    const done = build(`${ownMark()}\n${body}\n`)
    assert.equal(done.text, "")
    assert.ok(
      done.errors.some((error) => want.test(error)),
      done.errors.join("\n"),
    )
  })

test("스킬이 없앤 이름은 경고하고 문장을 저장소 규칙으로 남긴다", () => {
  const done = build(`${ownMark()}\n- 옛 규칙 문장 <!-- orch-rule: adr -->\n`)
  assert.deepEqual(done.errors, [])
  assert.match(done.warnings.join("\n"), /2줄: adr 은 스킬이 없앤 규칙 이름이다/)
  assert.ok(done.text.split("## 이 저장소의 규칙")[1].includes("옛 규칙 문장"))
})

test("코드 블록 안의 이름과 모르는 칸은 저장소가 쓴 글로 보고 그대로 둔다", () => {
  const body = "- 예시\n  ```\n- 예 <!-- orch-rule: no-such-rule -->\n  ```\n- {{MY_SLOT}} 은 그대로다"
  const done = build(`${ownMark()}\n${body}\n`)
  assert.deepEqual(done.errors, [])
  assert.ok(done.text.includes(body))
})

for (const slot of Object.keys(VALUES))
  test(`${slot} 값이 없으면 그 칸이 든 줄만 빠지고 다른 줄은 모두 남는다`, () => {
    const full = build(null).text.split("\n")
    const marked = build(null, { ...VALUES, [slot]: "@@자리@@" }).text.split("\n")
    const keep = full.filter((_, index) => !marked[index].includes("@@자리@@"))
    assert.ok(keep.length < full.length)
    const solid = (lines: string[]) => lines.filter((line) => line.trim() !== "")
    const done = build(null, { ...VALUES, [slot]: null })
    assert.deepEqual(solid(done.text.split("\n")), solid(keep))
    assert.equal(done.missing.length, 1)
    assert.match(done.missing[0].fix, /orch config set/)
    const none = build(null, { ...VALUES, [slot]: false })
    assert.equal(none.text, done.text, "해당 없음도 같은 줄을 뺀다")
    assert.deepEqual(none.missing, [], "해당 없음은 빠진 값이 아니다")
    // 칸이 든 줄에 하위 줄이 있으면 값이 빠질 때 하위 줄이 앞 규칙에 붙는다
    const lines = template.split("\n")
    lines.forEach((line, index) => {
      if (line.includes(`{{${slot}}}`) && !line.startsWith(" ")) assert.doesNotMatch(lines[index + 1] ?? "", /^\s+\S/, line)
    })
  })

test("저장소가 바꿔 쓴 규칙에만 쓰이던 값은 빠진 값으로 세지 않는다", () => {
  const done = build(`${ownMark()}\n- 검증은 CI 가 한다 <!-- orch-rule: verify -->\n`, { ...VALUES, VERIFY_CMD: null })
  assert.deepEqual(done.missing, [])
})

test("백틱으로 시작하는 값은 서식이 있는 글로 보고 다시 감싸지 않는다", () => {
  assert.ok(build(null, { ...VALUES, VERIFY_CMD: "`CLAUDE.md` 의 검사와 `npm test`" }).text.includes("검증 명령(`CLAUDE.md` 의 검사와 `npm test`)"))
})

test("백틱이 든 명령은 두 겹 백틱으로 감싼다", () => {
  assert.ok(build(null, { ...VALUES, VERIFY_CMD: "echo `date`" }).text.includes("검증 명령(`` echo `date` ``)"))
})

test("DECISION5 의 일반 규칙이 합친 문서에 모두 있다", () => {
  const { text } = build(null)
  for (const name of ["heavy-queue", "wait-for-checks", "git-safety", "pr-attribution", "no-timeout-command"]) assert.equal(count(text, `orch-rule: ${name} `), 1, name)
})

test("저장소 상태마다 띄울 수 있는지와 알릴 내용이 다르다", () => {
  const fresh = repo(FULL).read()
  assert.deepEqual([fresh.state, fresh.errors, fresh.warnings], ["absent", [], []])
  const empty = repo({ finish: { base_branch: "main" } }).read()
  assert.equal(empty.text, "")
  assert.match(empty.errors.join("\n"), /빠진 값 verify_command: orch config set worker\.common\.verify_command "<값>".* false --json/)
  const copy = repo(FULL, { ".orch/specs/spec-common.md": "## 공통 규칙\n" }).read()
  assert.equal(copy.state, "copy")
  assert.match(copy.errors.join("\n"), /orch spec common-migrate/)
  const own = repo({ finish: { base_branch: "main" } }, { ".orch/specs/spec-common.md": `${ownMark()}\n` }).read()
  assert.deepEqual([own.state, own.errors], ["own", []])
  assert.match(own.warnings.join("\n"), /빠진 값 verify_command/)
  assert.ok(!own.text.includes("orch-rule: verify "))
  assert.ok(own.text.includes("orch-rule: ready-status"))
})

test("지시서의 common 이 다른 자리면 파일이 있을 때만 쓴다", () => {
  const one = repo(FULL, { "other/spec-common.md": `${ownMark()}\n- 다른 자리 규칙\n` })
  assert.ok(one.read({ file: join(one.dir, "other", "spec-common.md") }).text.includes("다른 자리 규칙"))
  assert.match(one.read({ file: join(one.dir, "none", "spec-common.md") }).errors.join("\n"), /가리키는 파일이 없다/)
  assert.deepEqual(one.read({ file: one.file }).errors, [], "기본 자리는 파일이 없어도 처음 쓰는 저장소다")
})

test("finish.specs_dir 을 바꾼 저장소는 그 폴더의 파일을 읽는다", () => {
  const one = repo({ ...FULL, finish: { base_branch: "main", specs_dir: "work/specs" } }, { "work/specs/spec-common.md": `${ownMark()}\n- 옮긴 자리 규칙\n` })
  assert.ok(one.read().text.includes("옮긴 자리 규칙"))
})

test("틀린 설정 값은 합치지 않고 이유를 알린다", () => {
  for (const [value, want] of [
    ["false", /--json/],
    ["두\n줄", /한 줄/],
    [3, /한 줄/],
  ] as const) {
    const done = repo({ worker: { common: { verify_command: value } } }).read()
    assert.match(done.errors.join("\n"), want)
  }
  assert.match(
    repo({ worker: { common: { no_such: "x" } } })
      .read()
      .errors.join("\n"),
    /모르는 이름/,
  )
})

test("설정 검사표가 값 이름을 알고 null 은 생략으로 본다", () => {
  for (const name of Object.keys(COMMON_VALUES)) assert.equal(knownPath(["worker", "common", name]), "known")
  assert.equal(knownPath(["worker", "common", "no_such"]), "unknown")
  assert.deepEqual(problems({ worker: { common: { verify_command: null, format_command: false } } }), [])
  assert.equal(problems({ worker: { common: { verify_command: "false" } } }).length, 1)
})

test("정리 표시에서 보관한 원본 경로를 다시 읽는다", () => {
  assert.equal(keptOriginal(`${ownMark("/a b/state/common-rules/x-spec-common.md")}\n- 규칙`), "/a b/state/common-rules/x-spec-common.md")
  assert.equal(keptOriginal(ownMark()), null)
  assert.equal(keptOriginal(readFileSync(new URL("../../../templates/spec-common.md", import.meta.url), "utf8")), null)
})

test("항목 안의 코드 블록은 같은 글자의 닫는 줄까지 한 항목이다", () => {
  const text = ["- 앞 항목", "  ~~~md", "- 예시 항목", "```", "본문", "  ~~~", "- 뒤 항목"].join("\n")
  assert.deepEqual(
    topItems(text).map(({ head, end }) => [head, end]),
    [
      [0, 6],
      [6, 7],
    ],
  )
  const longer = ["- 앞 항목", "  ````md", "```", "- 예시 항목", "```", "  ````", "- 뒤 항목"].join("\n")
  assert.deepEqual(
    topItems(longer).map(({ head, end }) => [head, end]),
    [
      [0, 6],
      [6, 7],
    ],
  )
})

test("바꿔 쓴 항목의 닫히지 않은 코드 블록은 뒤의 공통 규칙을 삼키기 전에 줄 번호로 알린다", () => {
  const own = (close: string) => `${ownMark()}\n- 우리 방식이다. <!-- orch-rule: read-first -->\n  \`\`\`sh\n  npm test\n${close}`
  const broken = build(own(""))
  assert.equal(broken.text, "")
  assert.match(broken.errors.join("\n"), /^3줄: .*코드 블록이 닫히지 않아/)
  assert.deepEqual(build(own("  ```\n")).errors, [])
  // 문서 끝에 붙는 저장소 글은 뒤에 삼킬 규칙이 없다
  assert.deepEqual(build(`${ownMark()}\n- 저장소 규칙이다.\n  \`\`\`sh\n  npm test\n`).errors, [])
})

test("이유에 화살표나 꺾쇠가 든 표지도 규칙 이름으로 읽는다", () => {
  const done = build(`${ownMark()}\n- 우리 방식이다. <!-- orch-rule: status-only keep 이유: test -> check -->\n`)
  assert.deepEqual(done.errors, [])
  assert.equal(count(done.text, "orch-rule: status-only -->"), 1)
  assert.doesNotMatch(done.text, /test -> check/)
})

test("코드 블록 안의 잇단 빈 줄은 줄이지 않는다", () => {
  assert.match(build(`${ownMark()}\n- 예시다.\n  \`\`\`\n  a\n\n\n  b\n  \`\`\`\n\n\n\n- 다음이다.\n`).text, / {2}a\n\n\n {2}b\n {2}```\n\n- 다음이다/)
})

test("기능 루프가 없어도 worker는 사용자에게 직접 묻지 않고 코디네이터에게 결정을 요청한다", () => {
  const { text } = build(null, VALUES, (name) => name === "worker-ask")
  assert.match(text, /orch worker ask.*--decision/)
  assert.match(text, /질문 도구.*대화.*사용자에게 직접 묻지 않는다/)
})
