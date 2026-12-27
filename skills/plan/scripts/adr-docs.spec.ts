// adr-docs 가 문서의 일부를 코드로 잘못 읽어 깨진 링크를 놓치거나 맞는 문서를 막던 입력을 본다.

import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { test } from "node:test"
import { git, memoryCommand, read, run, SCRIPTS_DIR, tempDir, write } from "../tests/helpers.ts"
import type { Command } from "../tests/inproc.ts"
import { checkWrittenAdr, isChanged, prose } from "./adr-docs.ts"

const SCRIPT = [process.execPath, join(SCRIPTS_DIR, "adr-docs.ts")]

function repo(files: Record<string, string>): string {
  const root = tempDir("adr-docs-")
  git(root, "init", "-q", "-b", "main")
  for (const [path, text] of Object.entries(files)) write(join(root, path), text)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "init")
  return root
}

function check(root: string, args: string[] = ["check"], commands: Record<string, Command> = {}) {
  const done = run(SCRIPT, { cwd: root, args, commands })
  return { code: done.code, out: done.stdout.split("\n").filter(Boolean), err: done.stderr }
}

test("목록 표시나 인용 표시와 같은 줄에서 연 코드 블록 뒤도 검사한다", () => {
  for (const block of [
    "1. ```bash\n   [예시](example.md)\n   ```\n",
    "- - ~~~\n    [예시](example.md)\n    ~~~\n",
    "- ```md\n\t[예시](example.md)\n\t```\n",
    "> ```md\n> [예시](example.md)\n> ```\n",
  ]) {
    const r = check(repo({ "a.md": `${block}\n[깨짐](missing.md)\n` }))
    assert.deepEqual([r.code, r.out], [1, ["a.md:5: BROKEN_LINK missing.md"]], block)
  }
})

test("인용이 끝나면 그 안에서 연 코드 블록도 끝난다", () => {
  const r = check(repo({ "a.md": "> ```md\n> 예시\n\n[깨짐](missing.md)\n" }))
  assert.deepEqual(r.out, ["a.md:4: BROKEN_LINK missing.md"])
})

test("줄 처음의 인라인 코드와 들여쓴 코드 뒤의 코드 블록을 헷갈리지 않는다", () => {
  const inline = check(repo({ "a.md": "```adr``` 블록을 쓴다.\n\n[깨짐](missing.md)\n" }))
  assert.deepEqual(inline.out, ["a.md:3: BROKEN_LINK missing.md"])
  const indented = check(repo({ "a.md": "글\n\n    코드\n\n```md\n[예시](example.md)\n```\n\n[깨짐](missing.md)\n" }))
  assert.deepEqual(indented.out, ["a.md:9: BROKEN_LINK missing.md"])
})

test("코드 블록 안에 인용이나 목록처럼 보이는 줄이 있어도 블록은 이어진다", () => {
  assert.deepEqual(prose("```\n> ```\n- ```\n[예시](x.md)\n```\n글"), ["", "", "", "", "", "글"])
})

test("supersede 는 목록 안 코드 블록 뒤의 옛 링크도 고친다", () => {
  const root = repo({
    "docs/adr/001-a.md": "# ADR-001: 가\n\n- **status**: `accepted`\n",
    "docs/adr/002-b.md": "# ADR-002: 나\n\n[ADR-001](001-a.md) 을 대체한다.\n",
    "a.md": "1. ```bash\n   echo\n   ```\n\n[옛 결정](docs/adr/001-a.md)\n",
  })
  const r = check(root, ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md"])
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.match(read(join(root, "a.md")), /\(docs\/adr\/superseded\/001-a\.md\)/)
})

test("대괄호로 시작하는 문장은 참조 정의가 아니다", () => {
  const plain = check(repo({ "a.md": "[참고]: 이 문서는 초안이다.\n" }))
  assert.deepEqual([plain.code, plain.out], [0, []])
  const defs = check(repo({ "a.md": '[a]: gone1.md\n[b]: <gone 2.md> "제목"\n[c]: gone3.md (제목)\n' }))
  assert.deepEqual(defs.out, ["a.md:1: BROKEN_LINK gone1.md", "a.md:2: BROKEN_LINK gone 2.md", "a.md:3: BROKEN_LINK gone3.md"])

  const root = repo({
    "docs/adr/001-a.md": "# ADR-001: 가\n\n- **status**: `accepted`\n\n[참고]: 이 결정은 임시다.\n",
    "docs/adr/002-b.md": "# ADR-002: 나\n\n[ADR-001](001-a.md) 을 대체한다.\n",
  })
  check(root, ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md"])
  assert.match(read(join(root, "docs/adr/superseded/001-a.md")), /^\[참고\]: 이 결정은 임시다\.$/m)
})

test("링크 글에 대괄호가 있거나 이미지를 감싼 링크도 바깥 대상을 검사한다", () => {
  const r = check(repo({ "b.svg": "x", "a.md": "[배열 a[0] 규칙](missing.md)\n[![가이드](b.svg)](missing2.md)\n[![그림](gone.svg)](b.svg)\n" }))
  assert.deepEqual(r.out, ["a.md:1: BROKEN_LINK missing.md", "a.md:2: BROKEN_LINK missing2.md", "a.md:3: BROKEN_LINK gone.svg"])
})

test("BOM 이 있는 문서의 첫 제목도 앵커와 ADR 제목이다", () => {
  const root = repo({ "b.md": "\uFEFF# 첫 제목\n", "a.md": "[a](b.md#첫-제목)\n", "docs/adr/001-a.md": "\uFEFF# ADR-001: 가\n" })
  const r = check(root)
  assert.deepEqual([r.code, r.out], [0, []])
  check(root, ["write-index"])
  assert.match(read(join(root, "docs/adr/INDEX.md")), /\| 가 \| accepted \|/)
})

test("링크 대상의 상위 폴더를 지워 깨진 링크도 바뀐 쪽이다", () => {
  const changes = { changed: new Set<string>(), added: new Set<string>(), gone: new Set(["vendor/lib"]) }
  assert.equal(isChanged({ path: "a.md", line: 1, code: "BROKEN_LINK", message: "", target: "vendor/lib/x.md" }, changes), true)
  assert.equal(isChanged({ path: "a.md", line: 1, code: "BROKEN_LINK", message: "", target: "vendor/library.md" }, changes), false)
})

test("기준과 비교할 때 다른 워크트리의 기록을 정리하지 않는다", () => {
  const root = repo({ "a.md": "[옛](none.md)\n" })
  git(root, "checkout", "-q", "-b", "f")
  write(join(root, "a.md"), "[옛](none.md)\n글\n")
  const calls: string[] = []
  const recorded: Command = (args, call) => {
    calls.push(args.join(" "))
    return memoryCommand(args, call)
  }
  const r = check(root, ["check", "--changed-since", "main"], { git: recorded })
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.ok(calls.some((call) => call.startsWith("worktree remove")))
  assert.ok(!calls.some((call) => call.startsWith("worktree prune")), calls.join("\n"))
})

test("닫지 않은 목록 안 코드 블록은 그 항목에서 끝난다", () => {
  for (const block of ["- ```sh\n  npm ci\n", "- ~~~글~~~\n\n", "글\n\n    - ```\n"]) {
    const r = check(repo({ "a.md": `${block}\n다음 [b](gone.md)\n` }))
    assert.equal(r.code, 1, block)
    assert.match(r.out.join("\n"), /BROKEN_LINK gone\.md/)
  }
})

test("링크의 대상과 제목 안에 든 대괄호는 다른 링크가 아니다", () => {
  const r = check(repo({ "b.md": "글\n", "app/[id](x)/y.md": "글\n", "a.md": '[a](b.md "[c](d.md) 참고")\n[a](app/[id](x)/y.md)\n' }))
  assert.deepEqual([r.code, r.out], [0, []])
})

// CP949 로 적은 `가`
const CP949 = Buffer.from([0xb0, 0xa1])

test("UTF-8 이 아닌 문서는 경고로 알리고 종료 코드는 바꾸지 않는다", () => {
  const root = repo({ "a.md": "# 가\n", "docs/b.md": "# 나\n" })
  writeFileSync(join(root, "a.md"), Buffer.concat([Buffer.from("# "), CP949, Buffer.from("\n")]))
  const r = check(root)
  assert.deepEqual([r.code, r.out], [0, []])
  assert.match(r.err, /^경고: a\.md:1: NOT_UTF8 /m)
  // 범위 밖의 문서는 알리지 않는다
  assert.ok(!check(root, ["check", "--scope", "docs"]).err.includes("NOT_UTF8"))
})

test("supersede 는 UTF-8 이 아닌 문서를 고쳐 글자를 깨뜨리지 않고, 아무것도 쓰지 않은 채 끝난다", () => {
  const root = repo({
    "docs/adr/001-a.md": "# ADR-001: 가\n\n- **status**: `accepted`\n",
    "docs/adr/002-b.md": "# ADR-002: 나\n\n[ADR-001](001-a.md) 을 대체한다.\n",
    "a.md": "",
  })
  const body = Buffer.concat([CP949, Buffer.from("\n\n[옛 결정](docs/adr/001-a.md)\n")])
  writeFileSync(join(root, "a.md"), body)
  const before = read(join(root, "docs/adr/001-a.md"))
  const r = check(root, ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md"])
  assert.equal(r.code, 2, r.err)
  assert.match(r.err, /a\.md.*UTF-8/)
  assert.deepEqual(readFileSync(join(root, "a.md")), body)
  assert.equal(read(join(root, "docs/adr/001-a.md")), before)
})

// ---------- 거절하거나 멈추는 조건, 읽기 실패, 경계값 ----------

function adr(id: string, title: string, extra = "", status = "accepted") {
  return `# ${id}: ${title}\n\n- **status**: \`${status}\`\n${extra}- **결정**: 본문\n`
}

const OVERLAY = ".claude/plan-overlay.md"
const overlay = (...rows: string[]) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows.map((row) => `| ${row} |\n`).join("")}`
const warned = (err: string, code: string) => err.split("\n").filter((line) => line.startsWith("경고: ") && line.includes(` ${code} `))
const exists = (root: string, path: string) => existsSync(join(root, path))

// feature 브랜치로 옮긴 뒤 파일을 고친다. main 이 기준이다
function onFeature(root: string, files: Record<string, string>) {
  git(root, "checkout", "-qb", "feature")
  for (const [path, text] of Object.entries(files)) write(join(root, path), text)
}

test("옵션의 값을 빠뜨리면 뒤 옵션을 값으로 읽어 검사를 건너뛰지 않고 2 로 끝난다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/adr/001-b.md": adr("ADR-001", "나") })
  for (const args of [["--changed-since"], ["--scope"], ["--adr-dir", "--flat"], ["--index", "--flat"]]) {
    const r = check(root, ["check", ...args])
    assert.deepEqual([r.code, r.out], [2, []], args.join(" "))
    assert.ok(r.err.includes(`${args[0]} 에 값이 없다`), r.err)
  }
})

test("다른 하위 명령의 옵션을 주면 무시하고 파일을 쓰지 않고 2 로 끝난다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/adr/002-b.md": adr("ADR-002", "나") })
  const supersede = ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md"]
  for (const args of [
    ["write-index", "--dry-run"],
    ["write-index", "--changed-since", "main"],
    ["write-index", "--scope", "docs"],
    ["write-index", "--docs-audit"],
    ["check", "--by", "docs/adr/002-b.md"],
    ["check", "docs/adr/001-a.md"],
    [...supersede, "--scope", "docs"],
    ["supersede", "docs/adr/001-a.md", "docs/adr/002-b.md", "--by", "docs/adr/002-b.md"],
  ]) {
    const r = check(root, args)
    assert.equal(r.code, 2, `${args.join(" ")}\n${r.err}`)
  }
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("인자로 준 색인 방식과 대체 배치가 오버레이보다 앞서, 지우는 저장소에서도 --flat 이면 옛 ADR 을 지우지 않는다", () => {
  const files = {
    "docs/adr/001-a.md": adr("ADR-001", "가"),
    "docs/adr/002-b.md": adr("ADR-002", "나", "- **대체**: [ADR-001](001-a.md)\n"),
  }
  const supersede = ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md"]
  const flat = repo({ ...files, [OVERLAY]: overlay("ADR 대체 배치 | 지운다") })
  assert.equal(check(flat, [...supersede, "--flat"]).code, 0)
  assert.match(read(join(flat, "docs/adr/001-a.md")), /`superseded`/)

  const archived = repo({ ...files, [OVERLAY]: overlay("ADR 대체 배치 | 지운다") })
  assert.equal(check(archived, [...supersede, "--archive-dir-name", "old"]).code, 0)
  assert.match(read(join(archived, "docs/adr/old/001-a.md")), /`superseded`/)

  // 손으로 쓴 색인은 번호만 맞추면 통과한다
  const index = "- [ADR-001](001-a.md)\n- [ADR-002](002-b.md)\n"
  const ids = repo({ ...files, "docs/adr/INDEX.md": index, [OVERLAY]: overlay("ADR 색인 생성 | 한다") })
  assert.equal(check(ids).code, 1)
  assert.equal(check(ids, ["check", "--index", "ids"]).code, 0)
})

test("오버레이의 지운다를 백틱으로 감싸도 지우고, 색인 생성을 하지 않는다로 적어도 실행한다", () => {
  const root = repo({
    "docs/adr/001-a.md": adr("ADR-001", "가"),
    "docs/adr/002-b.md": adr("ADR-002", "나"),
    [OVERLAY]: overlay("ADR 대체 배치 | `지운다`", "ADR 색인 생성 | 하지 않는다"),
  })
  const r = check(root, ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md"])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual([exists(root, "docs/adr/001-a.md"), exists(root, "docs/adr/지운다")], [false, false])
})

test("ADR 폴더와 맞는 주제 폴더라도 규칙의 꼴이 틀리면 일부만 읽지 않고 2 로 끝난다", () => {
  const dirs = "ADR 폴더 | `docs/adr` `connectors/docs/adr` `modules/*/docs/adr`"
  const run = (rules: string) => check(repo({ [OVERLAY]: overlay(dirs, `ADR 폴더 주제 | ${rules}`), "docs/adr/001-a.md": adr("ADR-001", "가") }))
  assert.equal(run("이름 `con-` `connectors/docs/adr` 영역 `con-` `docs/adr`").code, 0)
  for (const rules of [
    "이름 `con nector` `connectors/docs/adr`",
    "이름 `con-` `connectors/docs/adr` 이름 `con-` `docs/adr`",
    "이름 `con-` `connectors/docs/adr` 그리고",
    "이름 `con-` `connectors/docs/adr` 종류 `b-` `docs/adr` 이름 `c-` `docs/adr`",
    "이름 `con-` `modules/*/docs/adr`",
    "이름 `con-` `/docs/adr`",
    "이름 `con-` `./docs/adr`",
    "이름 `con-` `docs//adr`",
  ]) {
    const r = run(rules)
    assert.equal(r.code, 2, rules)
    assert.match(r.err, /규칙마다 적는다/, rules)
  }
})

test("ADR 폴더 행이 없으면 폴더 주제를 기본 docs/adr 과 맞추고, --adr-dir 를 주면 주제를 보지 않는다", () => {
  const root = repo({ [OVERLAY]: overlay("ADR 폴더 주제 | 이름 `con-` `docs/adr`"), "docs/adr/001-con-a.md": adr("ADR-001", "가") })
  assert.equal(check(root).code, 0, check(root).err)

  const wrong = repo({
    [OVERLAY]: overlay("ADR 폴더 | `docs/adr` `connectors/docs/adr`", "ADR 폴더 주제 | 이름 `con-` `connectors/docs/adr`"),
    "docs/adr/001-con-a.md": adr("ADR-001", "가"),
  })
  assert.match(check(wrong).out.join("\n"), /ADR_FOLDER/)
  assert.deepEqual(check(wrong, ["check", "--adr-dir", "docs/adr"]).out, [])
})

test("폴더 주제는 가장 긴 이름 앞부분과 쉼표로 나눈 영역 하나하나를 보고, 영역 글로 이름을 맞추지 않는다", () => {
  const rows = overlay(
    "ADR 폴더 | `docs/adr` `connectors/docs/adr` `modules/board/docs/adr`",
    "ADR 폴더 주제 | 이름 `con-` `docs/adr` 이름 `con-api-` `connectors/docs/adr/` 영역 `board` `modules/board/docs/adr`",
  )
  const folders = (files: Record<string, string>) => check(repo({ [OVERLAY]: rows, ...files })).out.map((line) => line.split(" ").slice(0, 2).join(" "))
  assert.deepEqual(
    folders({
      "connectors/docs/adr/001-con-api-a.md": adr("ADR-001", "가"),
      "docs/adr/002-con-b.md": adr("ADR-002", "나"),
      "docs/adr/003-boarding.md": adr("ADR-003", "다"),
      "docs/adr/004-d.md": adr("ADR-004", "라", "- **영역**: `billing`, `con-api-`\n\n## 옛 기록\n\n- **영역**: `board`\n"),
    }),
    [],
  )
  assert.deepEqual(folders({ "docs/adr/001-a.md": adr("ADR-001", "가", "- **영역**: `merge`, `board`\n") }), ["docs/adr/001-a.md:4: ADR_FOLDER"])
  assert.deepEqual(folders({ "docs/adr/ADR-M01-con-api-a.md": adr("ADR-M01", "가") }), ["docs/adr/ADR-M01-con-api-a.md:1: ADR_FOLDER"])
})

test("ADR 폴더를 ./ 나 끝 빗금이나 첫 층의 별표로 적어도 겹친 번호를 찾는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/adr/001-b.md": adr("ADR-001", "나") })
  for (const dir of ["./docs/adr", "docs/adr/", "*/adr"]) {
    assert.deepEqual(check(root, ["check", "--adr-dir", dir]).out, ["docs/adr/001-b.md:1: ADR_DUPLICATE ADR-001 가 docs/adr/001-a.md 와 겹친다"], dir)
  }
})

test("ADR 폴더 안에 다른 ADR 폴더가 있으면 안쪽 폴더의 번호를 바깥 번호와 겹친 것으로 보지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/adr/board/001-b.md": adr("ADR-001", "나") })
  assert.deepEqual(check(root, ["check", "--adr-dir", "docs/adr", "--adr-dir", "docs/adr/board"]).out, [])
  assert.match(check(root).out.join("\n"), /ADR_DUPLICATE/)
})

test("이 저장소에서 쓰지 않는 꼴의 ADR 번호는 링크하지 않아도 막지 않는다", () => {
  const number = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "a.md": "다른 저장소의 ADR-M01 을 본다.\n" })
  assert.deepEqual(check(number).out, [])
  const area = repo({ "docs/adr/ADR-M01-a.md": adr("ADR-M01", "가"), "a.md": "다른 저장소의 ADR-20261007 / alpha 를 본다.\n" })
  assert.deepEqual(check(area).out, [])
})

test("날짜 꼴 ADR 번호의 빗금을 붙여 적어도 같은 ADR 을 찾는다", () => {
  const root = repo({
    "docs/adr/ADR-20261007-alpha.md": adr("ADR-20261007 / alpha", "가", "ADR-20261007/alpha 의 결정이다.\n"),
    "docs/adr/ADR-20261007-beta.md": adr("ADR-20261007 / beta", "나"),
    "a.md": "ADR-20261007/beta 를 본다.\n",
  })
  assert.deepEqual(check(root).out, ["a.md:1: ADR_UNLINKED ADR-20261007 / beta → 후보: docs/adr/ADR-20261007-beta.md"])
})

test("ADR 폴더 밖의 번호 붙은 문서는 그 번호의 ADR 로 세지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "notes/007-x.md": "ADR-007 을 따른다.\n" })
  assert.deepEqual(check(root).out, ["notes/007-x.md:1: ADR_UNLINKED ADR-007 → 후보 없음"])
})

test("대괄호로만 감싼 ADR 번호는 링크가 아니고, 정의가 있는 참조 링크와 정의 줄의 경로는 막지 않는다", () => {
  const root = repo({
    "docs/adr/ADR-M01-a.md": adr("ADR-M01", "가"),
    "a.md": "[ADR-M01] 을 본다.\n",
    "b.md": "[ADR-M01][돈] 과 [돈] 을 본다.\n\n[돈]: docs/adr/ADR-M01-a.md\n",
  })
  assert.deepEqual(check(root).out, ["a.md:1: ADR_UNLINKED ADR-M01 → 후보: docs/adr/ADR-M01-a.md"])
})

test("머리말로 시작하지 않는 문서는 본문 구분선 앞의 ADR 번호도 검사하고, BOM 이 있어도 머리말은 뺀다", () => {
  const root = repo({
    "docs/adr/001-a.md": adr("ADR-001", "가"),
    "a.md": "ADR-001 을 본다.\n\n---\n\n글\n",
    "b.md": "\uFEFF---\nsource: ADR-001\n---\n글\n",
  })
  assert.deepEqual(check(root).out, ["a.md:1: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-a.md"])
})

test("Markdown 이 아닌 파일의 줄 표시, 맨 위로 가는 빈 앵커, 대문자로 적은 앵커를 깨진 앵커로 막지 않는다", () => {
  const root = repo({ "run.ts": "1\n", "b.md": "# API 키\n", "a.md": "[줄](run.ts#L1) [위로](#) [키](b.md#API-키)\n" })
  assert.deepEqual(check(root).out, [])
})

test("저장소 밖을 가리키는 링크는 그 파일이 있을 때만 통과하고, 저장소 루트를 가리키는 링크는 막지 않는다", () => {
  const parent = tempDir("adr-docs-outside-")
  const root = join(parent, "repo")
  write(join(parent, "shared.md"), "# 공용\n")
  write(join(root, "docs/a.md"), "[공용](../../shared.md) [없음](../../gone.md)\n[루트](../)\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", "-A")
  assert.deepEqual(check(root).out, ["docs/a.md:1: BROKEN_LINK ../../gone.md"])
})

test("대체된 부분은 그 항목이 이어지는 동안만 읽어, 뒤 항목이나 제목, 문단의 ADR 링크를 대체 관계로 보지 않는다", () => {
  const relation = (rest: string) => {
    const root = repo({
      "docs/adr/001-a.md": `# ADR-001: 가\n\n- **status**: \`accepted\`\n${rest}`,
      "docs/adr/002-b.md": adr("ADR-002", "나", "- **대체**: [ADR-001](001-a.md)\n"),
      "docs/adr/003-c.md": adr("ADR-003", "다"),
    })
    const r = check(root)
    assert.deepEqual([r.code, r.out, warned(r.err, "ADR_PARTIAL_STACK")], [0, [], []], rest + r.err)
    check(root, ["write-index"])
    return /^\| \[ADR-001\].*\| ([^|]*) \|$/m.exec(read(join(root, "docs/adr/INDEX.md")))?.[1]
  }
  const by = "[ADR-002](002-b.md)"
  for (const rest of [
    `- **대체된 부분**: ${by}\n- **참고**: [ADR-003](003-c.md)\n`,
    `- **대체된 부분**: ${by}\n## 참고\n[ADR-003](003-c.md)\n`,
    `- **대체된 부분**: ${by}\n\n[ADR-003](003-c.md) 도 본다.\n`,
    `- **대체된 부분**: 한 줄을\n${by} 가 바꿨다.\n`,
    `- **대체된 부분**:\n\n  ${by} 가 바꿨다.\n`,
    // 식별자가 없는 링크 글, 코드 스팬 안의 예시, 다른 저장소의 ADR, 거듭 적은 링크는 대체한 ADR 을 늘리지 않는다
    `- **대체된 부분**: ${by}, [방법](003-c.md), \`[ADR-003](003-c.md)\`, [ADR-009](https://example.com/009.md), ${by}\n`,
  ])
    assert.equal(relation(rest), by, rest)
})

test("대체된 부분이 없는 파일을 가리키면 실행이 멈추지 않고 깨진 링크로 알린다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가", "- **대체된 부분**: [ADR-009](009-gone.md)\n") })
  assert.deepEqual(check(root).out, ["docs/adr/001-a.md:4: BROKEN_LINK 009-gone.md"])
})

test("제목 앞에 다른 줄이 있거나 본문이 다른 ADR 을 인용해도 처음 나온 제목과 status 를 쓰고, 제목이 없어도 멈추지 않는다", () => {
  const root = repo({
    "docs/adr/001-a.md": "<!-- 가져온 기록 -->\n\n# ADR-001: 가\n\n- **status**: `accepted`\n\n## 옛 기록\n\n## ADR-000: 옛 제목\n\n- **status**: `superseded`\n",
    "docs/adr/002-b.md": "제목 없는 기록이다.\n",
  })
  const r = check(root)
  assert.deepEqual([r.code, r.out], [0, []], r.err)
  assert.equal(check(root, ["write-index"]).code, 0)
  const index = read(join(root, "docs/adr/INDEX.md"))
  assert.match(index, /\| 가 \| accepted \|/)
  assert.match(index, /\| 제목 확인 필요 \| accepted \|/)
})

test("색인에는 그 폴더의 ADR 만 싣고, 다른 폴더의 ADR 은 폴더 이름을 붙여 적는다", () => {
  const root = repo({
    "docs/adr/001-a.md": adr("ADR-001", "가", "- **대체**: [ADR-001](../../modules/m/docs/adr/001-b.md)\n"),
    "modules/m/docs/adr/001-b.md": adr("ADR-001", "나", "- **대체된 부분**: [ADR-001](../../../../docs/adr/001-a.md)\n", "superseded"),
  })
  const args = ["write-index", "--adr-dir", "docs/adr", "--adr-dir", "modules/*/docs/adr", "--flat"]
  const first = check(root, args)
  assert.equal(first.err, "썼다: docs/adr/INDEX.md\n썼다: modules/m/docs/adr/INDEX.md\n")
  const rows = (path: string) =>
    read(join(root, path))
      .split("\n")
      .filter((line) => /^(?:## |\| \[)/.test(line))
  assert.deepEqual(rows("docs/adr/INDEX.md"), ["## 현행", "| [ADR-001](001-a.md) | 가 | accepted | - |", "## 대체됨"])
  assert.deepEqual(rows("modules/m/docs/adr/INDEX.md"), ["## 현행", "## 대체됨", "| [ADR-001](001-b.md) | 나 | superseded | [root ADR-001](../../../../docs/adr/001-a.md) |"])
  // 달라진 것이 없으면 쓰지 않는다
  assert.equal(check(root, args).err, "")
})

test("손으로 쓴 색인이 다른 폴더의 같은 번호를 링크해도 빠진 번호를 알리고, 다른 문서로 가는 링크에는 멈추지 않는다", () => {
  const root = repo({
    "docs/adr/001-a.md": adr("ADR-001", "가"),
    "docs/adr/README.md": "# 안내\n",
    "docs/adr/INDEX.md": "[안내](README.md) [양식](https://example.com/adr.md) [모듈 ADR-001](../../modules/m/docs/adr/001-b.md)\n",
    "modules/m/docs/adr/001-b.md": adr("ADR-001", "나"),
  })
  assert.deepEqual(check(root).out, ["docs/adr/INDEX.md:1: INDEX_DESYNC 색인에 없다: ADR-001"])
})

test("대체된 ADR 을 아직 따르는 현행 ADR 은 경고하고, 대체한 ADR 과 이력인 ADR 은 경고하지 않는다", () => {
  const link = "- **맥락**: [ADR-001](superseded/001-a.md)\n"
  const root = repo({
    "docs/adr/superseded/001-a.md": adr("ADR-001", "가", "- **대체된 부분**: [ADR-002](../002-b.md), [ADR-003](../003-c.md)\n", "superseded"),
    "docs/adr/002-b.md": adr("ADR-002", "나", link),
    "docs/adr/003-c.md": adr("ADR-003", "다", link),
    "docs/adr/004-d.md": adr("ADR-004", "라", link),
    "docs/adr/superseded/005-e.md": adr("ADR-005", "마", "- **맥락**: [ADR-001](001-a.md)\n", "superseded"),
  })
  const r = check(root)
  assert.equal(r.code, 0, r.out.join("\n"))
  assert.deepEqual(
    warned(r.err, "ADR_SUPERSEDED_REF").map((line) => line.split(" ")[1]),
    ["docs/adr/004-d.md:4:"],
  )
  assert.deepEqual(warned(r.err, "ADR_PARTIAL_STACK"), [])
})

// ---------- --changed-since 와 --scope ----------

test("원래 두 번 적혀 있던 깨진 링크는 다른 줄을 고쳐도 둘 다 PR 밖 위반이다", () => {
  const root = repo({ "a.md": "[옛](none.md)\n[옛](none.md)\n" })
  onFeature(root, { "a.md": "[옛](none.md)\n[옛](none.md)\n\n고친 줄\n" })
  const r = check(root, ["check", "--changed-since", "main"])
  assert.deepEqual([r.code, r.out], [0, ["PR 밖 위반:", "a.md:1: BROKEN_LINK none.md", "a.md:2: BROKEN_LINK none.md"]])
})

test("커밋하지 않고 폴더째 지워 깨진 폴더 링크는 이번 변경이다", () => {
  const root = repo({ "a.md": "[안내](guide/old/)\n", "guide/old/x.md": "글\n" })
  onFeature(root, {})
  git(root, "rm", "-q", "guide/old/x.md")
  const r = check(root, ["check", "--changed-since", "main"])
  assert.deepEqual([r.code, r.out], [1, ["a.md:1: BROKEN_LINK guide/old/"]])
})

test("두 ADR 을 모두 고치지 않았으면 원래 없던 되짚는 링크를 이번 변경으로 세지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가", "- **대체된 부분**: [ADR-002](002-b.md)\n"), "docs/adr/002-b.md": adr("ADR-002", "나") })
  onFeature(root, { "a.md": "글\n" })
  const r = check(root, ["check", "--changed-since", "main"])
  assert.equal(r.code, 0, r.out.join("\n"))
  assert.match(r.out.join("\n"), /^PR 밖 위반:\n.*ADR_BACKLINK/)
})

test("옛 자리의 기능 폴더 안 파일을 고치면 기준에 있던 폴더 위반도 이번 변경이다", () => {
  const root = repo({ [OVERLAY]: overlay("기능 폴더 배치 | `영역`", "기능 영역 | `board`"), "docs/features/login/spec.md": "# 스펙\n" })
  onFeature(root, { "docs/features/login/spec.md": "# 스펙\n\n고친 줄\n" })
  const r = check(root, ["check", "--changed-since", "main"])
  assert.equal(r.code, 1)
  assert.match(r.out[0], /^docs\/features\/login:1: FEATURE_FLAT /)
})

test("양식이 생기기 전의 ADR 을 커밋으로 한 번, 작업 트리에서 또 한 번 옮겨도 새 ADR 양식을 요구하지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가") })
  git(root, "checkout", "-qb", "feature")
  git(root, "mv", "docs/adr/001-a.md", "docs/adr/001-b.md")
  git(root, "commit", "-qm", "move")
  git(root, "mv", "docs/adr/001-b.md", "docs/adr/001-c.md")
  const r = check(root, ["check", "--changed-since", "main"])
  assert.deepEqual([r.code, r.out], [0, []])
})

test("다른 ADR 을 지우면서 더한 새 ADR 도 양식을 보고, 이미 대체된 채 더한 ADR 은 보지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가") })
  git(root, "checkout", "-qb", "feature")
  git(root, "rm", "-q", "docs/adr/001-a.md")
  write(join(root, "docs/adr/002-b.md"), adr("ADR-002", "나"))
  write(join(root, "docs/adr/003-c.md"), adr("ADR-003", "다", "", "superseded"))
  const r = check(root, ["check", "--changed-since", "main", "--flat"])
  assert.equal(r.code, 1)
  assert.deepEqual([...new Set(r.out.map((line) => line.split(" ").slice(0, 2).join(" ")))], ["docs/adr/002-b.md:1: FORM_ADR"])
})

test("이름이 같은 문서를 둘 지우고 하나를 더하면 어느 쪽을 옮겼는지 고르지 않고 새 문서로 검사한다", () => {
  const path = (module: string) => `modules/${module}/docs/data-schema.md`
  const run = (...gone: string[]) => {
    const root = repo({ [path("a")]: "# 스키마\n", [path("b")]: "# 스키마\n" })
    git(root, "checkout", "-qb", "feature")
    for (const module of gone) git(root, "rm", "-q", path(module))
    write(join(root, path("c")), "# 스키마\n\n새로 쓴 글이다.\n")
    return check(root, ["check", "--changed-since", "main"])
  }
  assert.equal(run("a").code, 0)
  const both = run("a", "b")
  assert.equal(both.code, 1)
  assert.match(both.out.join("\n"), new RegExp(`^${path("c")}:1: FORM_MARKER `, "m"))
})

test("stage 한 새 ADR 도 새 ADR 로 보고, 고치지 않은 문서의 글자 문제는 알리지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "a.md": "", "b.md": "" })
  const broken = Buffer.concat([CP949, Buffer.from("\n")])
  writeFileSync(join(root, "a.md"), broken)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "cp949")
  onFeature(root, { "docs/adr/002-b.md": adr("ADR-002", "나") })
  git(root, "add", "-A")
  writeFileSync(join(root, "b.md"), broken)
  const r = check(root, ["check", "--changed-since", "main"])
  assert.equal(warned(r.err, "ADR_TYPE_MISSING").length, 1, r.err)
  assert.deepEqual(
    warned(r.err, "NOT_UTF8").map((line) => line.split(" ")[1]),
    ["b.md:1:"],
  )
})

// 고른 git 호출만 실패하게 한 가짜
const failing =
  (match: (args: string[]) => boolean): Command =>
  (args, call) =>
    match(args) ? { status: 128, stdout: "", stderr: "fatal\n" } : memoryCommand(args, call)

test("이름 바꾸기 조회가 실패해도 바뀐 파일의 위반을 세고, 기준 문서를 읽지 못하면 새 문서로 보지 않고 멈춘다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "a.md": "글\n" })
  onFeature(root, { "a.md": "[깨짐](gone.md)\n" })
  git(root, "commit", "-qam", "edit")
  const args = ["check", "--changed-since", "main"]
  const renames = check(root, args, { git: failing((a) => a[0] === "diff" && a.includes("-M")) })
  assert.deepEqual([renames.code, renames.out], [1, ["a.md:1: BROKEN_LINK gone.md"]], renames.err)

  write(join(root, "docs/adr/001-a.md"), adr("ADR-001", "나"))
  assert.match(check(root, args).out.join("\n"), /^a\.md:1: BROKEN_LINK gone\.md$/)
  const unread = check(root, args, { git: failing((a) => a[0] === "show") })
  assert.equal(unread.code, 2)
  assert.match(unread.err, /기준 커밋의 문서를 읽지 못했다: docs\/adr\/001-a\.md/)
})

test("기준을 꺼낼 때 저장소의 훅을 돌리지 않고, 임시 폴더를 남기지 않는다", () => {
  const root = repo({ "a.md": "[옛](none.md)\n" })
  onFeature(root, { "a.md": "[옛](none.md)\n글\n" })
  let added: string[] = []
  const recorded: Command = (args, call) => {
    if (args.includes("worktree") && args.includes("add")) added = args
    return memoryCommand(args, call)
  }
  assert.equal(check(root, ["check", "--changed-since", "main"], { git: recorded }).code, 0)
  assert.deepEqual(added.slice(0, 2), ["-c", "core.hooksPath=/dev/null"])
  const tree = added.find((arg) => arg.includes("adr-docs-base-"))
  assert.ok(tree, added.join(" "))
  assert.equal(existsSync(dirname(tree)), false)
})

test("서브모듈 폴더 자체를 가리키던 링크도 서브모듈을 빼서 깨지면 이번 변경이다", () => {
  const root = repo({ "a.md": "[모듈](vendor)\n" })
  onFeature(root, { "a.md": "[모듈](vendor)\n고친 줄\n" })
  const withSubmodule: Command = (args, call) => {
    const done = memoryCommand(args, call)
    return args[0] === "ls-tree" ? { ...done, stdout: `160000 commit ${"0".repeat(40)}\tvendor\0${String(done.stdout)}` } : done
  }
  const r = check(root, ["check", "--changed-since", "main"], { git: withSubmodule })
  assert.deepEqual([r.code, r.out], [1, ["a.md:1: BROKEN_LINK vendor"]])
})

test("없는 범위를 주면 아무것도 보지 않은 채 통과하지 않고, 범위가 저장소 루트면 전체를 본다", () => {
  const root = repo({ "docs/a.md": "[깨짐](none.md)\n" })
  assert.equal(check(root, ["check", "--scope", "doc"]).code, 2)
  assert.deepEqual(check(root, ["check", "--scope", "."]).out, ["docs/a.md:1: BROKEN_LINK none.md"])
})

test("범위 밖 ADR 의 위반과 경고, 양식은 어느 종류도 내지 않는다", () => {
  const root = repo({
    [OVERLAY]: overlay("ADR 폴더 | `docs/adr` `connectors/docs/adr`", "ADR 폴더 주제 | 이름 `con-` `connectors/docs/adr`", "ADR 개정 방식 | 본문을 고친다"),
    "docs/adr/001-con-a.md": `${adr("ADR-001", "잠그고, 거절한다", "- **대체된 부분**: [ADR-002](002-b.md)\n")}- **개정**: 글\n`,
    "docs/adr/001-c.md": adr("ADR-001", "다"),
    "docs/adr/002-b.md": adr("ADR-002", "나"),
    "app/a.md": "글\n",
  })
  onFeature(root, { "docs/adr/003-d.md": adr("ADR-003", "라") })
  const all = check(root, ["check", "--changed-since", "main"])
  for (const code of ["ADR_DUPLICATE", "ADR_FOLDER", "ADR_REVISION", "ADR_BACKLINK", "FORM_ADR"]) assert.match(all.out.join("\n"), new RegExp(` ${code} `))
  assert.equal(warned(check(root).err, "ADR_TITLE_JOINED").length, 1)

  const changed = check(root, ["check", "--changed-since", "main", "--scope", "app"])
  assert.deepEqual([changed.code, changed.out, changed.err], [0, [], "검사한 Markdown: 1개, ADR 폴더: 1개\n"])
  const plain = check(root, ["check", "--scope", "app"])
  assert.deepEqual([plain.code, plain.out, plain.err], [0, [], "검사한 Markdown: 1개, ADR 폴더: 1개\n"])
})

test("고아 문서 검사와 README 누락 검사는 하나만 켜도 그 검사만 하고, 하위 폴더의 상대 링크와 바깥 주소를 읽는다", () => {
  const files = {
    "README.md": "# 문서\n\n[밖](https://example.com) [위로](#문서) [색인](docs/INDEX.md)\n",
    "docs/INDEX.md": "[나](b.md)\n",
    "docs/README.md": "# 문서\n",
    "docs/b.md": "글\n",
    "c.md": "글\n",
  }
  const audit = (row: string, ...args: string[]) =>
    check(repo({ ...files, ".claude/docs-audit-overlay.md": row }), ["check", "--docs-audit", ...args]).out.map((line) => line.split(" ").slice(0, 3).join(" "))
  assert.deepEqual(
    audit("| 고아 문서 검사 | `켜기` |\n").map((line) => line.split(" ").slice(0, 2).join(" ")),
    ["c.md:1: ORPHAN_DOC"],
  )
  const readme = "| README 누락 검사 | `켜기` |\n"
  assert.deepEqual(audit(readme), ["README.md:1: README_MISSING c.md", "docs/README.md:1: README_MISSING INDEX.md", "docs/README.md:1: README_MISSING b.md"])
  assert.deepEqual(audit(readme, "--scope", "docs/b.md"), ["docs/README.md:1: README_MISSING b.md"])
})

// ---------- 작성 훅이 부르는 checkWrittenAdr ----------

// 훅처럼 저장소 폴더를 넘겨 함수로 부른다
const written = (root: string, path: string) => checkWrittenAdr(root, path)

test("작성 훅은 기본 브랜치 이름이 무엇이든 기준을 찾고, 기준이 없거나 무시하는 파일이면 판정하지 않는다", () => {
  const files = { ".gitignore": "docs/adr/009-*\n", "docs/adr/001-a.md": adr("ADR-001", "가") }
  const NEW = "docs/adr/002-b.md"
  for (const ref of ["refs/heads/main", "refs/heads/master", "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/remotes/origin/HEAD"]) {
    const root = repo(files)
    git(root, "checkout", "-qb", "feature")
    git(root, "branch", "-D", "main")
    assert.equal(written(root, "docs/adr/001-a.md"), null)
    if (ref.endsWith("/HEAD")) {
      git(root, "update-ref", "refs/remotes/origin/develop", "HEAD")
      git(root, "symbolic-ref", ref, "refs/remotes/origin/develop")
    } else git(root, "update-ref", ref, "HEAD")
    write(join(root, NEW), adr("ADR-002", "나"))
    git(root, "add", "-A")
    git(root, "commit", "-qm", "add")
    assert.equal(written(root, NEW)?.isNew, true, ref)
    write(join(root, "docs/adr/009-local.md"), adr("ADR-009", "무시"))
    assert.equal(written(root, "docs/adr/009-local.md"), null)
  }
})

test("작성 훅은 고치지 않은 ADR 과, 이름을 바꾼 ADR 에 원래 있던 깨진 링크를 알리지 않는다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가", "", "superseded"), "docs/adr/002-b.md": adr("ADR-002", "나", "- **맥락**: [옛](none.md)\n") })
  git(root, "checkout", "-qb", "feature")
  git(root, "mv", "docs/adr/002-b.md", "docs/adr/002-c.md")
  git(root, "commit", "-qm", "move")
  assert.deepEqual(written(root, "docs/adr/001-a.md"), { isNew: false, lines: [] })
  assert.deepEqual(written(root, "docs/adr/002-c.md"), { isNew: false, lines: [] })
})

// ---------- supersede ----------

const OLD = "docs/adr/001-a.md"
const MOVED = "docs/adr/superseded/001-a.md"
const NEXT = "docs/adr/002-b.md"
const next = adr("ADR-002", "나", "- **대체**: [ADR-001](001-a.md)\n")
const replace = (root: string, ...args: string[]) => check(root, ["supersede", OLD, "--by", NEXT, ...args])

test("보관 폴더로 옮긴 ADR 에서 바깥 주소와 앵커는 그대로 두고, 상대 링크는 꼴을 지킨 채 같은 대상을 가리킨다", () => {
  const links = [
    "[밖](https://example.com/001-a.md)",
    "[메일](mailto:a@example.com)",
    "[루트](/docs/b.md)",
    "[절](#결정)",
    "[자기](001-a.md#결정)",
    "[원문](../b.md?plain=1)",
    "[띄움]( ../b.md )",
    "[꺾쇠](<../b c.md>)",
    "[폴더](../guide/)",
  ]
  const root = repo({
    [OLD]: adr("ADR-001", "가", `${links.join("\n")}\n\n[정의]: <../b c.md>\n\n`),
    [NEXT]: next,
    "docs/b.md": "글\n",
    "docs/b c.md": "글\n",
    "docs/guide/x.md": "글\n",
  })
  replace(root)
  const moved = read(join(root, MOVED)).split("\n")
  assert.deepEqual(moved.slice(3, 15), [
    ...links.slice(0, 5),
    "[원문](../../b.md?plain=1)",
    "[띄움]( ../../b.md )",
    "[꺾쇠](<../../b%20c.md>)",
    "[폴더](../../guide/)",
    "",
    "[정의]: <../../b%20c.md>",
    "",
  ])
})

test("옛 ADR 을 가리키던 문서는 줄 바꿈 꼴을 지킨 채 고치고, 관계없는 UTF-8 아닌 문서가 있어도 멈추지 않는다", () => {
  const root = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: next, "a.md": "[밖](https://example.com)\r\n[옛](docs/adr/001-a.md)\r\n", "b.md": "" })
  const other = Buffer.concat([CP949, Buffer.from("\n")])
  writeFileSync(join(root, "b.md"), other)
  const r = replace(root)
  assert.equal(r.code, 0, r.err)
  assert.equal(read(join(root, "a.md")), "[밖](https://example.com)\r\n[옛](docs/adr/superseded/001-a.md)\r\n")
  assert.deepEqual(readFileSync(join(root, "b.md")), other)
})

test("status 가 없는 옛 ADR 은 제목 바로 아래에 status 와 대체 표시를 넣고, 코드 블록의 예시는 고치지 않는다", () => {
  const added = "- **status**: `superseded`\n- **대체된 부분**: [ADR-002](../002-b.md) 가 이 결정을 대체한다.\n"
  const example = "```md\n- **status**: `accepted`\n- **결정**: 예시\n```\n"
  for (const [before, title] of [
    ["", "# ADR-001: 가\n"],
    ["<!-- 가져온 기록 -->\n", "# ADR-001: 가\n"],
    ["", "\uFEFF# ADR-001: 가\n"],
  ]) {
    const root = repo({ [OLD]: `${before}${title}\n${example}`, [NEXT]: next })
    replace(root)
    assert.equal(read(join(root, MOVED)), `${before}${title}${added}\n${example}`)
  }
})

test("새 ADR 이 대체된 부분 밖에서만 링크돼 있으면 대체 표시를 넣고, 이미 그 항목에 있으면 거듭 넣지 않는다", () => {
  const by = "[ADR-002](002-b.md)"
  const inserted = (rest: string) => {
    const root = repo({ [OLD]: `# ADR-001: 가\n\n- **status**: \`accepted\`\n${rest}`, [NEXT]: next, "docs/adr/003-c.md": adr("ADR-003", "다", "- **대체**: [ADR-001](001-a.md)\n") })
    return replace(root).out.some((line) => line.includes("SUPERSEDE_MARKER"))
  }
  const other = "- **대체된 부분**: [ADR-003](003-c.md) 이 일부를, [ADR-009](https://example.com/009.md) 가 일부를 바꿨다.\n"
  for (const rest of [`${other}- **참고**: ${by}\n`, `${other}## 참고\n${by}\n`, `${other}\n${by} 도 본다.\n`]) assert.equal(inserted(rest), true, rest)
  for (const rest of [`- **대체된 부분**: 전체를\n${by} 가 바꿨다.\n`, `- **대체된 부분**:\n\n  ${by} 가 바꿨다.\n`]) assert.equal(inserted(rest), false, rest)
})

test("결정 항목이 여러 문단이거나 바로 제목이 오거나 파일 끝이어도 대체 표시는 결정 항목 바로 뒤에 들어간다", () => {
  const head = "# ADR-001: 가\n\n- **status**: `superseded`\n"
  const marker = "- **대체된 부분**: [ADR-002](../002-b.md) 가 이 결정을 대체한다."
  for (const [decision, rest] of [
    ["- **결정**: 본문\n\n  이어지는 문단\n", "- **이유**: 까닭\n"],
    ["- **결정**: 본문\n", "## 이유\n\n까닭\n"],
    ["- **결정**: 본문\n", ""],
  ]) {
    const root = repo({ [OLD]: `${head}${decision}${rest}`, [NEXT]: next })
    replace(root)
    assert.equal(read(join(root, MOVED)), `${head}${decision}${marker}\n${rest}`)
  }
  const root = repo({ [OLD]: `${head}- **결정**: 본문`, [NEXT]: next })
  assert.equal(replace(root).code, 0)
  assert.equal(read(join(root, MOVED)), `${head}- **결정**: 본문\n${marker}`)
})

test("옛 ADR 과 새 ADR 이 같은 파일이거나 내용이 stage 에만 남아 있으면 지우지 않는다", () => {
  const same = repo({ [OLD]: adr("ADR-001", "가") })
  for (const args of [[], ["--delete"]]) {
    assert.equal(check(same, ["supersede", OLD, "--by", `./${OLD}`, ...args]).code, 2)
    assert.equal(read(join(same, OLD)), adr("ADR-001", "가"))
  }

  const staged = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: adr("ADR-002", "나") })
  write(join(staged, OLD), adr("ADR-001", "stage 에만 있는 글"))
  git(staged, "add", "-A")
  write(join(staged, OLD), adr("ADR-001", "가"))
  assert.equal(replace(staged, "--delete").code, 2)
  assert.ok(exists(staged, OLD))
})

test("지울 때 손으로 쓴 색인의 링크도 남은 링크로 보이고, 생성한 색인과 지운 파일 자신의 링크는 보이지 않는다", () => {
  const index = "- [ADR-001](001-a.md)\n- [ADR-002](002-b.md)\n"
  const files = { [OLD]: adr("ADR-001", "가", "[자기](001-a.md)\n"), [NEXT]: adr("ADR-002", "나"), "a.md": "[밖](https://example.com)\n\n[옛]: <docs/adr/001-a.md>\n" }
  const left = (r: { out: string[] }) => r.out.filter((line) => /LINK_LEFT|INDEX_WRITE/.test(line)).map((line) => line.split(" ").slice(0, 2).join(" "))
  const ids = repo({ ...files, "docs/adr/INDEX.md": index })
  assert.deepEqual(left(replace(ids, "--delete")), ["a.md:3: LINK_LEFT", "docs/adr/INDEX.md:1: LINK_LEFT"])
  assert.equal(read(join(ids, "docs/adr/INDEX.md")), index)

  const generated = repo({ ...files, "docs/adr/INDEX.md": index })
  assert.deepEqual(left(replace(generated, "--delete", "--index", "generated")), ["a.md:3: LINK_LEFT", "docs/adr/INDEX.md:1: INDEX_WRITE"])
})

test("영역 이름 없이 ADR로 시작하는 파일의 번호도 링크가 없으면 알린다", () => {
  const r = check(
    repo({
      "docs/adr/ADR-001-a.md": adr("ADR-001", "가"),
      "a.md": "ADR-001을 본다. ADR-009도 본다.\n",
    }),
  )
  assert.equal(r.code, 1)
  assert.match(r.out.join("\n"), /ADR_UNLINKED ADR-001 → 후보: docs\/adr\/ADR-001-a\.md\n.*ADR_UNLINKED ADR-009 → 후보 없음/)
})

test("링크 글이나 경로의 앞뒤에서 줄을 접어도 링크가 시작한 줄에 위반을 알린다", () => {
  const r = check(repo({ "a.md": "[긴\n글](missing.md)\n\n[경로](\nmissing2.md\n)\n\n[나뉜\n\n문단](무시.md)\n" }))
  assert.deepEqual([r.code, r.out], [1, ["a.md:1: BROKEN_LINK missing.md", "a.md:4: BROKEN_LINK missing2.md"]])
})

test("괄호에 제목을 적어도 깨진 링크를 검사한다", () => {
  const r = check(repo({ "a.md": "[x](none.md (제목))\n" }))
  assert.deepEqual([r.code, r.out], [1, ["a.md:1: BROKEN_LINK none.md"]])
})

test("정의가 있는 참조만 ADR 링크로 보고 정의가 없는 참조는 알린다", () => {
  const r = check(
    repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "a.md": "[ADR-001][참조   이름]\n[ADR-001][]\n[ADR-001][none]\n\n[참조 이름]: docs/adr/001-a.md\n[ADR-001]: docs/adr/001-a.md\n",
    }),
  )
  assert.deepEqual([r.code, r.out], [1, ["a.md:3: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-a.md"]])
})

test("오버레이에서 백틱으로 감싸지 않은 ADR 폴더 이름을 알린다", () => {
  const r = check(
    repo({
      ".claude/plan-overlay.md": "| ADR 폴더 | `docs/adr`, modules/m/docs/adr |\n",
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "modules/m/docs/adr/001-b.md": adr("ADR-001", "나"),
      "modules/m/docs/adr/001-c.md": adr("ADR-001", "다"),
    }),
  )
  assert.equal(r.code, 2)
  assert.match(r.err, /ADR 폴더.*modules\/m\/docs\/adr/)
})

test("저장소 밖 검사 범위는 사용법 오류로 끝낸다", () => {
  const r = check(repo({ "a.md": "[깨짐](none.md)\n" }), ["check", "--scope", ".."])
  assert.equal(r.code, 2)
  assert.match(r.err, /범위.*\.\./)
})

test("비어 있거나 빈칸만 있는 ADR 폴더 인자는 사용법 오류로 끝낸다", () => {
  const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/adr/001-b.md": adr("ADR-001", "나") })
  for (const dir of ["", " \t"]) {
    const r = check(root, ["check", "--adr-dir", dir])
    assert.equal(r.code, 2)
    assert.match(r.err, /--adr-dir/)
  }
})

test("README에 링크하지 않은 새 문서는 이번 변경에 생긴 위반으로 센다", () => {
  const root = repo({ "README.md": "# 안내\n", "old.md": "# 기존 누락\n", ".claude/docs-audit-overlay.md": "| README 누락 검사 | `켜기` |\n" })
  write(join(root, "new.md"), "# 새 문서\n")
  const r = check(root, ["check", "--docs-audit", "--changed-since", "main"])
  assert.deepEqual([r.code, r.out], [1, ["README.md:1: README_MISSING new.md", "PR 밖 위반:", "README.md:1: README_MISSING old.md"]])
})

test("마지막 링크를 지워 고아가 된 문서는 이번 변경에 생긴 위반으로 센다", () => {
  const root = repo({
    "README.md": "[문서](target.md)\n",
    "target.md": "# 문서\n",
    "old.md": "# 기존 고아\n",
    ".claude/docs-audit-overlay.md": "| 고아 문서 검사 | `켜기` |\n",
  })
  write(join(root, "README.md"), "# 안내\n")
  const r = check(root, ["check", "--docs-audit", "--changed-since", "main"])
  assert.deepEqual([r.code, r.out], [1, ["target.md:1: ORPHAN_DOC 다른 문서에서 이 문서로 오는 링크가 없다", "PR 밖 위반:", "old.md:1: ORPHAN_DOC 다른 문서에서 이 문서로 오는 링크가 없다"]])
})

test("링크 글 속 대괄호가 있어도 ADR 번호를 링크로 보고 대체 관계를 색인에 쓴다", () => {
  const root = repo({
    [OLD]: adr("ADR-001", "가", "- **대체된 부분**: [ADR-002 [초안]](002-b.md)\n", "superseded"),
    [NEXT]: adr("ADR-002", "나", "[ADR-001 [이력]](001-a.md)\n"),
  })
  assert.equal(check(root, ["check", "--flat"]).code, 0)
  assert.equal(check(root, ["write-index", "--flat"]).code, 0)
  assert.match(read(join(root, "docs/adr/INDEX.md")), /superseded \| \[ADR-002\]\(002-b\.md\)/)
})

test("GitHub 원문 줄 앵커는 허용하고 일반 제목 앵커는 계속 검사한다", () => {
  const r = check(
    repo({
      "b.md": "# 제목\n\n한 줄\n다음 줄\n",
      "a.md": "[원문](b.md?plain=1#L3) [범위](b.md?plain=1#L3-L4)\n[없는 제목](b.md?plain=1#없는-제목)\n[렌더링](b.md#L3)\n",
    }),
  )
  assert.deepEqual([r.code, r.out], [1, ["a.md:2: BROKEN_ANCHOR b.md?plain=1#없는-제목", "a.md:3: BROKEN_ANCHOR b.md#L3"]])
})

test("Markdown 문장 부호를 역슬래시로 감싼 링크 경로도 찾는다", () => {
  const r = check(repo({ "a.md": String.raw`[x](a\_b.md) [x](a\(b\).md)`, "a_b.md": "글", "a(b).md": "글" }))
  assert.deepEqual([r.code, r.out], [0, []])
})

test("HTML 주석의 예시 링크와 ADR 번호는 건너뛰고 주석 앞뒤의 링크는 검사한다", () => {
  const r = check(
    repo({
      [OLD]: adr("ADR-001", "가"),
      "a.md": "[앞](before.md) <!-- [예시](none.md) ADR-001 --> [뒤](after.md)\n\n<!--\n[예시](none.md)\n\n~~~\n-->\n[끝](last.md)\n",
    }),
  )
  assert.deepEqual([r.code, r.out], [1, ["a.md:1: BROKEN_LINK before.md", "a.md:1: BROKEN_LINK after.md", "a.md:8: BROKEN_LINK last.md"]])
})

test("보관 폴더로 옮겨도 저장소 밖 상대 링크는 같은 파일을 가리킨다", () => {
  const parent = tempDir("adr-docs-external-")
  const root = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: next })
  const external = join(parent, "x.md")
  write(external, "# 바깥\n")
  const link = relative(join(root, "docs/adr"), external)
  write(join(root, OLD), adr("ADR-001", "가", `[밖](${link}#바깥)\n`))
  assert.equal(check(root).code, 0)
  const r = replace(root)
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.ok(read(join(root, MOVED)).includes(`[밖](${relative(dirname(join(root, MOVED)), external)}#바깥)`))
})

test("섞인 줄 바꿈은 링크를 고친 뒤에도 각 줄에서 그대로 남는다", () => {
  const root = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: next, "a.md": "[앞](https://example.com)\n[옛](docs/adr/001-a.md)\r\n마지막\n" })
  assert.equal(replace(root).code, 0)
  assert.equal(read(join(root, "a.md")), "[앞](https://example.com)\n[옛](docs/adr/superseded/001-a.md)\r\n마지막\n")
})

test("추가할 예정으로 표시한 ADR에도 새 ADR 경고를 낸다", () => {
  const root = repo({ "README.md": "# 안내\n" })
  write(join(root, OLD), adr("ADR-001", "가", "- **decision-type**: `domain-policy`\n"))
  const intentToAdd: Command = (args, call) => (args[0] === "status" ? { status: 0, stdout: ` A ${OLD}\0`, stderr: "" } : memoryCommand(args, call))
  const r = check(root, ["check", "--changed-since", "main"], { git: intentToAdd })
  assert.match(r.err, /ADR_POLICY_TYPE/)
})

test("기준의 서브모듈을 조회하지 못하면 검사 오류로 알린다", () => {
  const root = repo({ "a.md": "# 가\n" })
  write(join(root, "a.md"), "[깨짐](none.md)\n")
  const failTree: Command = (args, call) => (args[0] === "ls-tree" ? { status: 1, stdout: "", stderr: "조회 실패" } : memoryCommand(args, call))
  const r = check(root, ["check", "--changed-since", "main"], { git: failTree })
  assert.equal(r.code, 2)
  assert.match(r.err, /서브모듈/)
})

test("옛 ADR로 가는 여러 줄 링크도 보이는 대상만 바꾸고 각 줄 바꿈을 지킨다", () => {
  const body = "\uFEFF[옛\r\n결정](\ndocs/adr/001-a.md\r\n) <!-- [예시](docs/adr/001-a.md) -->\n"
  const root = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: next, "a.md": body })
  assert.equal(replace(root).code, 0)
  assert.equal(read(join(root, "a.md")), body.replace("docs/adr/001-a.md", MOVED))
})

test("주석 속 ADR 상태와 결정은 대체 표시를 넣을 때 무시한다", () => {
  const example = "<!--\n- **status**: `accepted`\n- **결정**: 예시\n-->\n"
  const root = repo({ [OLD]: example + adr("ADR-001", "가"), [NEXT]: next })
  const r = replace(root, "--flat")
  assert.equal(r.code, 0, r.err)
  const output = read(join(root, OLD))
  assert.ok(output.startsWith(example))
  assert.match(output.slice(example.length), /- \*\*status\*\*: `superseded`\n- \*\*결정\*\*: 본문\n- \*\*대체된 부분\*\*:/)
})

test("파일에 없는 원문 줄이나 뒤집힌 줄 범위는 깨진 앵커다", () => {
  const r = check(
    repo({
      "b.md": "# 제목\n두 번째 줄\n",
      "a.md": "[마지막](b.md?plain=1#L2) [없는 줄](b.md?plain=1#L3)\n[없는 끝](b.md?plain=1#L1-L3) [뒤집힘](b.md?plain=1#L2-L1)\n",
    }),
  )
  assert.deepEqual([r.code, r.out], [1, ["a.md:1: BROKEN_ANCHOR b.md?plain=1#L3", "a.md:2: BROKEN_ANCHOR b.md?plain=1#L1-L3", "a.md:2: BROKEN_ANCHOR b.md?plain=1#L2-L1"]])
})

test("주석을 닫은 뒤 같은 줄에 글이 있어도 주석 속 상태는 고치지 않는다", () => {
  const example = "<!--\n- **status**: `accepted` --> 보이는 안내\n\n"
  const root = repo({ [OLD]: example + adr("ADR-001", "가"), [NEXT]: next })
  const r = replace(root, "--flat")
  assert.equal(r.code, 0, r.err)
  const output = read(join(root, OLD))
  assert.ok(output.startsWith(example))
  assert.match(output.slice(example.length), /^# ADR-001: 가\n\n- \*\*status\*\*: `superseded`/m)
})

test("들여쓴 주석 다음에 기존 대체 링크가 이어지면 대체 항목을 또 쓰지 않는다", () => {
  const original = adr("ADR-001", "가", "- **대체된 부분**: 새 결정 참고\n  <!-- 이유 -->\n  [ADR-002](002-b.md)\n", "superseded")
  const root = repo({ [OLD]: original, [NEXT]: next })
  const r = replace(root, "--flat")
  assert.equal(r.code, 0, r.err)
  assert.equal(read(join(root, OLD)), original)
})

test("상태 줄의 HTML 주석은 보존하고 상태 값만 바꾼다", () => {
  const original = "# ADR-001: 가\n\n- **status**: <!-- 참고 메모 --> `accepted`\n- **결정**: 본문\n"
  const root = repo({ [OLD]: original, [NEXT]: next })
  const r = replace(root, "--flat")
  assert.equal(r.code, 0, r.err)
  assert.match(read(join(root, OLD)), /^- \*\*status\*\*: <!-- 참고 메모 --> `superseded`$/m)
})

test("결정에서 들여쓴 주석 뒤에 이어지는 참고 링크 다음에 대체 항목을 넣는다", () => {
  const original = adr("ADR-001", "가") + "\n  <!-- 덧붙이는 근거 -->\n  [ADR-003](003-c.md)도 참고한다.\n"
  const root = repo({ [OLD]: original, [NEXT]: next, "docs/adr/003-c.md": adr("ADR-003", "다") })
  const r = replace(root, "--flat")
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.match(read(join(root, OLD)), /\[ADR-003\]\(003-c\.md\)도 참고한다\.\n- \*\*대체된 부분\*\*:/)
})

test("결정 뒤의 독립 주석과 들여쓴 제목은 별도 절로 보고 대체 표시를 결정 아래에 둔다", () => {
  const original = adr("ADR-001", "가") + "\n<!-- 아래 절 -->\n ## 별도 제목\n별도 설명\n"
  const root = repo({ [OLD]: original, [NEXT]: next })
  const r = replace(root, "--flat")
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.match(read(join(root, OLD)), /- \*\*결정\*\*: 본문\n- \*\*대체된 부분\*\*: [^\n]+\n\n<!-- 아래 절 -->/)
})

test("첫 줄에 BOM과 독립 주석이 있는 문서의 코드 예시는 ADR을 옮겨도 그대로 둔다", () => {
  const original = "\uFEFF<!-- 아래는 코드 예시다 -->\n    [옛](docs/adr/001-a.md)\n"
  const root = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: next, "a.md": original })
  const r = replace(root)
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.equal(read(join(root, "a.md")), original)
})

test("결정 아래 들여쓴 소제목의 참고 링크를 대체 관계로 옮기지 않는다", () => {
  const original = adr("ADR-001", "가") + "\n  ## 추가 근거\n  [ADR-003](003-c.md)도 참고한다.\n"
  const root = repo({ [OLD]: original, [NEXT]: next, "docs/adr/003-c.md": adr("ADR-003", "다") })
  const r = replace(root, "--flat", "--index", "generated")
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.match(read(join(root, OLD)), /\[ADR-003\]\(003-c\.md\)도 참고한다\.\n- \*\*대체된 부분\*\*:/)
  const row = read(join(root, "docs/adr/INDEX.md"))
    .split("\n")
    .find((line) => line.startsWith("| [ADR-001]"))
  assert.match(row ?? "", /\[ADR-002\]\(002-b\.md\)/)
  assert.doesNotMatch(row ?? "", /ADR-003/)
})

test("목록 표시 뒤에 공백만 있어도 다음 문단의 링크를 검사한다", () => {
  const r = check(repo({ "a.md": "-   \n  첫째 문단\n\n  <!-- 메모 -->\n    [실제 링크](missing.md)\n" }))
  assert.deepEqual([r.code, r.out], [1, ["a.md:5: BROKEN_LINK missing.md"]])
})

test("인용문에서 줄을 접은 링크의 위반을 원문의 시작 줄에 알린다", () => {
  const r = check(
    repo({
      "a.md": "# 문서\n\n> [긴\n> 글](missing.md)\n>\n>> [경로](\n>> other.md\n>> )\n\n> [나뉜\n>\n> 문단](무시.md)\n",
    }),
  )
  assert.deepEqual([r.code, r.out], [1, ["a.md:3: BROKEN_LINK missing.md", "a.md:6: BROKEN_LINK other.md"]])
})

test("접두사가 있는 숫자형 ADR만 쓰면 다른 저장소의 날짜형 참조를 건너뛴다", () => {
  const r = check(
    repo({
      "docs/adr/ADR-001-a.md": adr("ADR-001", "가"),
      "a.md": "다른 저장소의 ADR-20261007 을 참고한다.\n",
    }),
  )
  assert.deepEqual([r.code, r.out], [0, []])
})

test("ADR을 옮길 때 인용문 표시와 줄 바꿈을 보존하고 링크 대상만 고친다", () => {
  const original = "> [옛\r\n> 결정](\n>   docs/adr/001-a.md\r\n> )\n"
  const root = repo({ [OLD]: adr("ADR-001", "가"), [NEXT]: next, "a.md": original })
  const r = replace(root)
  assert.equal(r.code, 0, r.out.join("\n") + r.err)
  assert.equal(read(join(root, "a.md")), original.replace(OLD, MOVED))
})
