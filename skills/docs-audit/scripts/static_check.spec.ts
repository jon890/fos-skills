// static_check 가 깨진 문서를 통과시키거나 멀쩡한 문서를 잡던 결함의 회귀 테스트. 내보내는 스킬이라 Node 내장 모듈과 이 스킬의 파일만 쓴다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, describe, test } from "node:test"
import { markRepo, run } from "../tests/inproc.ts"
import { parseLine } from "./findings.ts"
import { main, mdFiles } from "./static_check.ts"
import { useIo } from "./text.ts"

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function lines(body: string, path = "t.md"): string[] {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "static-check-")))
  roots.push(root)
  markRepo(root)
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), body)
  return run("static_check.ts", [], { cwd: root }).stdout.split("\n").filter(Boolean)
}

const SKIPPED = "헤딩 레벨 건너뜀 (h1 → h4)"

describe("코드 블록의 경계", () => {
  test("닫지 않은 ~~~ 블록과 다른 글자, 짧은 표시로 닫은 블록을 잡는다", () => {
    assert.deepEqual(lines("# 가\n\n~~~bash\nls\n"), ["t.md: 코드 펜스 짝이 안 맞음 (~~~ 1개)"])
    assert.deepEqual(lines("# 가\n\n```bash\nls\n~~~\n"), ["t.md: 코드 펜스 짝이 안 맞음 (``` 1개)"])
    assert.deepEqual(lines("# 가\n\n````md\nls\n```\n"), ["t.md: 코드 펜스 짝이 안 맞음 (``` 1개)"])
  })

  test("닫는 줄에 글이 붙어 끝까지 열린 블록을 잡는다", () => {
    assert.deepEqual(lines("# 가\n\n```bash\nls\n```bash\n"), ["t.md: 코드 펜스 짝이 안 맞음 (``` 2개)"])
  })

  test("닫는 줄을 빠뜨린 채 다음 블록을 연 문서는 계속 잡는다", () => {
    assert.deepEqual(lines("```\n가\n```bash\n나\n```\n"), ["t.md: 코드 펜스 짝이 안 맞음 (``` 3개)"])
  })

  test("더 긴 바깥 블록 안의 예시와 한 줄짜리 ```코드``` 는 짝을 깨지 않는다", () => {
    assert.deepEqual(lines("# 가\n\n````md\n```bash\n````\n"), [])
    assert.deepEqual(lines("# 가\n\n~~~md\n```bash\n~~~\n"), [])
    assert.deepEqual(lines("# 가\n\n```ls``` 를 친다.\n"), [])
    assert.deepEqual(lines("# 가\n\n- ```bash\n  ls\n  ```\n"), [])
  })

  test("인용 밖에서 연 블록은 안에 적은 인용과 목록 예시로 닫히거나 어긋나지 않는다", () => {
    assert.deepEqual(lines("# 가\n\n```md\n> ```bash\n> ls\n> ```\n```\n"), [])
    assert.deepEqual(lines("# 가\n\n```text\n- ```bash\n```\n"), [])
    assert.deepEqual(lines("# 가\n\n```md\n> ```\n```\n\n#### 넷\n"), [`t.md:7: ${SKIPPED}`])
  })

  test("코드 블록이 끝난 뒤의 제목은 보고, 안의 제목은 보지 않는다", () => {
    assert.deepEqual(lines("# 가\n\n~~~md\n#### 예시\n~~~\n"), [])
    assert.deepEqual(lines("# 가\n\n````md\n```\n````\n\n#### 넷\n\n```\n```\n"), [`t.md:7: ${SKIPPED}`])
    assert.deepEqual(lines("# 가\n\n> ```\n> #### 예시\n> ```\n\n#### 넷\n"), [`t.md:7: ${SKIPPED}`])
  })

  test("책임 설명 목록은 네 글자 펜스의 언어도 읽는다", () => {
    const body = "````text\nsrc/ (가, 나, 다)\n````\n"
    assert.deepEqual(lines(body, "docs/code-architecture.md"), ["docs/code-architecture.md:2: WARN LISTED_ITEMS 책임 설명에 목록을 늘어놓았다 → (가, 나, 다)"])
  })
})

describe("표", () => {
  const head = "| 가 | 나 |\n| --- | --- |\n"

  test("- 로 시작하는 데이터 행도 열을 센다", () => {
    assert.deepEqual(lines(`${head}| -v | 값 | 남는다 |\n| - | 하나 |\n`), ["t.md:3: 표 열 수 불일치 (헤더 2칸, 이 행 3칸)"])
    assert.deepEqual(lines(`${head}| - |\n`), ["t.md:3: 표 열 수 불일치 (헤더 2칸, 이 행 1칸)"])
  })

  test("끝 파이프는 생략해도 열 수가 같다", () => {
    assert.deepEqual(lines(`${head}| 하나 | 둘\n`), [])
    assert.deepEqual(lines("| 가 | 나\n| --- | ---\n| 하나 |\n"), ["t.md:3: 표 열 수 불일치 (헤더 2칸, 이 행 1칸)"])
  })

  test("들여 쓴 코드의 상자 그림은 표가 아니고, 목록 안의 표는 계속 본다", () => {
    assert.deepEqual(lines("# 가\n\n    | 지역 변수 |\n    | 반환 주소 | <- RSP\n\n끝\n"), [])
    assert.deepEqual(lines("# 가\n\n    | 머리 |\n    |------|\n    | 몸 | <- RSP\n\n끝\n"), [])
    assert.deepEqual(lines("- 목록\n이어진 글\n\n    | 가 | 나 |\n    | --- | --- |\n    | 하나 |\n"), ["t.md:6: 표 열 수 불일치 (헤더 2칸, 이 행 1칸)"])
    for (const end of ["# 그림", "---", "> 인용", "```\nx\n```"]) assert.deepEqual(lines(`- 가\n${end}\n\n    | 머리 |\n    |------|\n    | 몸 | <- RSP\n`), [], end)
    assert.equal(lines("- 가\n\n  ```\n  x\n  ```\n\n    | 가 | 나 |\n    | --- | --- |\n    | 하나 |\n").length, 1)
    assert.deepEqual(lines("글[^1]\n\n[^1]: 각주\n\n    | 가 | 나 |\n    | --- | --- |\n    | 하나 |\n"), ["t.md:7: 표 열 수 불일치 (헤더 2칸, 이 행 1칸)"])
    assert.deepEqual(lines("1.  목록\n\n    | 가 | 나 |\n    | --- | --- |\n    | 하나 |\n"), ["t.md:5: 표 열 수 불일치 (헤더 2칸, 이 행 1칸)"])
  })

  test("코드 블록 바로 뒤에서 시작한 표는 앞 표와 다른 표다", () => {
    assert.deepEqual(lines(`${head}| 1 | 2 |\n\`\`\`bash\nls\n\`\`\`\n| 가 | 나 | 다 |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n`), [])
    assert.deepEqual(lines(`${head}\`\`\`bash\nls\n\`\`\`\n| 가 | 나 | 다 |\n| --- | --- | --- |\n| 1 | 2 |\n`), ["t.md:8: 표 열 수 불일치 (헤더 3칸, 이 행 2칸)"])
  })

  test("책임 설명 목록은 - 로 시작하는 행과 끝 파이프 없는 행도 본다", () => {
    const path = "docs/code-architecture.md"
    assert.equal(lines(`${head}| -v | (가, 나, 다) |\n`, path).length, 1)
    assert.equal(lines(`${head}| src/ | (가, 나, 다)\n`, path).length, 1)
  })
})

describe("제목", () => {
  test("들여쓴 제목과 BOM 뒤의 제목도 제목이다", () => {
    assert.deepEqual(lines("# 가\n\n   #### 넷\n"), [`t.md:3: ${SKIPPED}`])
    assert.deepEqual(lines("\uFEFF# 가\n\n#### 넷\n"), [`t.md:3: ${SKIPPED}`])
  })

  test("구분선으로 시작한 문서의 제목은 머리말로 넘기지 않는다", () => {
    assert.deepEqual(lines("---\n\n# 가\n\n참고: 본문이다.\n\n#### 넷\n\n---\n\n끝\n"), [`t.md:7: ${SKIPPED}`])
    assert.deepEqual(lines("---\n# 가\n#### 넷\n---\n"), [`t.md:3: ${SKIPPED}`])
  })

  test("머리말(frontmatter)의 # 주석은 제목이 아니다", () => {
    assert.deepEqual(lines("---\n# 주석\nname: a\n---\n\n### 셋\n"), [])
    assert.deepEqual(lines("---\nplan: 012-feat-login\n---\n\n# 가\n"), ["t.md:2: PLAN_REF 계획서를 번호로 가리킨다 → 012-feat-login"])
  })
})

describe("HTML 주석", () => {
  test("여러 줄 주석 안의 제목과 표는 보지 않고, 주석 뒤는 계속 본다", () => {
    assert.deepEqual(lines("# 가\n\n<!--\n### 예시\n| 가 | 나 |\n| --- | --- |\n| 1 |\n-->\n\n## 나\n"), [])
    assert.deepEqual(lines("# 가\n\n<!-- 안내\n## 예시\n-->\n\n#### 넷\n"), [`t.md:7: ${SKIPPED}`])
    assert.deepEqual(lines("# 가\n\n<!-- 한 줄 -->\n#### 넷\n"), [`t.md:4: ${SKIPPED}`])
  })

  test("들여 쓰지 않은 주석은 목록을 끝내고, 들여 쓴 주석은 목록을 잇는다", () => {
    const table = "    | 가 | 나 |\n    | --- | --- |\n    | 하나 |\n"
    assert.deepEqual(lines(`- 항목\n\n<!-- 안내\n메모 -->\n\n${table}`), [])
    assert.deepEqual(lines(`- 항목\n\n  <!-- 안내\n  메모 -->\n\n${table}`), ["t.md:8: 표 열 수 불일치 (헤더 2칸, 이 행 1칸)"])
  })

  test("닫지 않은 주석과 코드로 적은 주석 표시는 뒤의 위반을 숨기지 않는다", () => {
    assert.deepEqual(lines("# 가\n\n<!-- 안내\n\n#### 넷\n"), [`t.md:5: ${SKIPPED}`])
    assert.deepEqual(lines("# 가\n\n    <!--\n\n#### 넷\n\n글 -->\n"), [`t.md:5: ${SKIPPED}`])
  })

  test("주석 안에서도 계획서 번호는 계속 잡는다", () => {
    assert.deepEqual(lines("# 가\n\n<!--\nplan012 를 본다\n-->\n"), ["t.md:4: PLAN_REF 계획서를 번호로 가리킨다 → plan012"])
  })
})

test("범위를 둘 이상 주면 첫 범위만 보고 통과하지 않고 사용법 오류로 끝낸다", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "static-check-")))
  roots.push(root)
  markRepo(root)
  mkdirSync(join(root, "docs"))
  writeFileSync(join(root, "docs/a.md"), "# 가\n")
  writeFileSync(join(root, "README.md"), "# 가\n\n#### 넷\n")
  for (const script of ["static_check.ts", "run_static_check.ts"]) {
    assert.equal(run(script, ["", "docs", "README.md"], { cwd: root }).code, 2, script)
    assert.equal(run(script, ["", "docs"], { cwd: root }).code, 0, script)
  }
})

// git 이 정해 둔 목록을 내는 저장소에서 부른다
function withFiles<T>(names: string[], fn: () => T): { value: T; stderr: string } {
  let stderr = ""
  const spawnSync = (_command: string, args: string[]) => ({ status: 0, stdout: Buffer.from(args[0] === "ls-files" ? names.map((name) => `${name}\0`).join("") : "/repo\n"), stderr: "" })
  const previous = useIo({ spawnSync: spawnSync as never, write: (fd, text) => void (stderr += fd === 2 ? text : "") })
  try {
    return { value: fn(), stderr }
  } finally {
    useIo(previous)
  }
}

test("병합 충돌로 색인에 여러 번 있는 파일은 한 번만 본다", () => {
  assert.deepEqual(withFiles(["a.md", "a.md", "a.md", "b.md"], () => mdFiles(".")).value, ["a.md", "b.md"])
})

test("검사가 도중에 던지면 위반(1)이 아니라 실행 실패(2)다", () => {
  let stderr = ""
  const previous = useIo({
    spawnSync: (() => {
      throw new Error("git 을 띄우지 못했다")
    }) as never,
    write: (fd, text) => void (stderr += fd === 2 ? text : ""),
  })
  try {
    assert.equal(main([]), 2)
  } finally {
    useIo(previous)
  }
  assert.equal(stderr, "실행 오류: git 을 띄우지 못했다\n")
})

test("UTF-8 이 아닌 문서는 경고 줄을 내고, 깨지지 않은 줄의 위반은 계속 본다", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "static-check-")))
  roots.push(root)
  markRepo(root)
  const warning = (path: string) => `${path}: WARN NOT_UTF8 UTF-8 이 아니어서 제대로 읽지 못했다. UTF-8 로 바꾼 뒤 다시 검사한다`
  // CP949 로 적은 `# 가`
  writeFileSync(join(root, "cp949.md"), Buffer.from([0x23, 0x20, 0xb0, 0xa1, 0x0a]))
  writeFileSync(join(root, "utf16.md"), Buffer.from("\uFEFF# 가\n\n#### 넷\n", "utf16le"))
  // 원래 U+FFFD 를 적은 문서와 BOM 이 있는 문서는 바르게 읽은 것이다
  writeFileSync(join(root, "ok.md"), "\uFEFF# 가 \uFFFD\n")
  const direct = run("static_check.ts", [], { cwd: root })
  assert.deepEqual([direct.code, direct.stdout.split("\n").filter(Boolean)], [0, [warning("cp949.md"), warning("utf16.md")]])
  const table = run("run_static_check.ts", [], { cwd: root })
  assert.equal(table.code, 0)
  assert.ok(table.stdout.includes("| 통과 (경고 2줄) |"), table.stdout)
  // 다음 단계인 findings.ts 가 경고로 읽는다
  assert.deepEqual(parseLine(warning("cp949.md")), { file: "cp949.md", line: null, rule: "NOT_UTF8", severity: "warn", message: warning("cp949.md").slice("cp949.md: WARN ".length) })

  writeFileSync(join(root, "cp949.md"), Buffer.concat([Buffer.from([0x23, 0x20, 0xb0, 0xa1, 0x0a]), Buffer.from("\n#### 넷\n")]))
  const broken = run("static_check.ts", [], { cwd: root })
  assert.equal(broken.code, 1)
  assert.deepEqual(broken.stdout.split("\n").filter(Boolean), [`cp949.md:3: ${SKIPPED}`, warning("cp949.md"), warning("utf16.md")])
})
