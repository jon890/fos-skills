// adr-docs 가 문서의 일부를 코드로 잘못 읽어 깨진 링크를 놓치거나 맞는 문서를 막던 입력을 본다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { git, memoryCommand, read, run, SCRIPTS_DIR, tempDir, write } from "../tests/helpers.ts"
import type { Command } from "../tests/inproc.ts"
import { isChanged, prose } from "./adr-docs.ts"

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
