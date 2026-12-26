// adr-docs.ts 를 임시 git 저장소 표본에서 명령으로 돌려 stdout 줄과 종료 코드를 본다.
// 프로세스를 띄우지 않는다. 명령은 이 프로세스에서 main 을 부르고, git 은 helpers.ts 의 git 메모리 가짜가 받는다.
// plan 은 팀으로 내보내는 스킬이라 Node 내장 모듈과 자기 폴더만 import 한다.

import assert from "node:assert/strict"
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { anchorsOf, expandDirGlob, hasEntry, idPattern, isRevisionLine, joinedTitle, parseAdrName, renderIndex, slugify } from "../scripts/adr-docs.ts"
import { type Command, git, memoryCommand, run as runCommand, SCRIPTS_DIR, tempDir } from "./helpers.ts"

const SCRIPT = [process.execPath, join(SCRIPTS_DIR, "adr-docs.ts")]

test("영역을 적은 ADR 이 하나라도 있으면 색인에 영역 열이 나온다", () => {
  const root = repo({
    "docs/adr/001-a.md": "# ADR-001: 가\n\n- **status**: `accepted`\n- **영역**: `board`\n",
    "docs/adr/002-b.md": "# ADR-002: 나\n\n- **status**: `accepted`\n",
    "docs/adr/003-c.md": "# ADR-003: 다\n\n- **status**: `accepted`\n- **영역**: `board`, `merge`\n",
  })
  assert.equal(run(root, "write-index").code, 0)
  const index = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
  assert.match(index, /\| 번호 \| 영역 \| 결정 \| 상태 \| 대체 관계 \|\n\| --- \| --- \| --- \| --- \| --- \|/)
  assert.match(index, /\| \[ADR-001\]\(001-a\.md\) \| board \| 가 \| accepted \| - \|/)
  assert.match(index, /\| \[ADR-002\]\(002-b\.md\) \| - \| 나 \| accepted \| - \|/)
  assert.match(index, /\| \[ADR-003\]\(003-c\.md\) \| board, merge \| 다 \| accepted \| - \|/)
})

test("glob 의 별표는 폴더 이름 한 조각을 맞추고 마침표는 글자 그대로다", () => {
  const root = tempDir("adr-glob-")
  mkdirSync(join(root, "docs", "a.b"), { recursive: true })
  mkdirSync(join(root, "docs", "axb"), { recursive: true })
  mkdirSync(join(root, "docs", ".hidden"), { recursive: true })
  assert.deepEqual(expandDirGlob(root, "docs/a.*"), ["docs/a.b"])
  assert.deepEqual(expandDirGlob(root, "docs/*"), ["docs/a.b", "docs/axb"])
})

function repo(files: Record<string, string>) {
  const root = tempDir("adr-docs-")
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "t@example.com")
  git(root, "config", "user.name", "t")
  write(root, files)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "init", "--allow-empty")
  return root
}

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

function run(root: string, ...args: string[]) {
  return runWith({}, root, ...args)
}

// commands 로 git 같은 명령을 바꿔 끼워 부른다
function runWith(commands: Record<string, Command>, root: string, ...args: string[]) {
  const done = runCommand(SCRIPT, { cwd: root, args, commands })
  return { code: done.code, out: done.stdout.split("\n").filter(Boolean), err: done.stderr }
}

// 새로 더하는 ADR 은 양식의 필수 항목을 모두 갖춰야 한다
const REST = "- **맥락**: 본문\n- **대안 기각**: 본문\n- **감당할 것**: 본문\n"

function adr(id: string, title: string, extra = "", status = "accepted") {
  return `## ${id}: ${title}\n\n- **status**: \`${status}\`\n${extra}- **결정**: 본문\n`
}

describe("순수 함수", () => {
  test("한글 제목과 코드 스팬, 링크 글의 슬러그", () => {
    assert.equal(slugify("대체한 뒤 검사"), "대체한-뒤-검사")
    assert.equal(slugify("`adr-docs.ts` 의 [옵션](x.md)!"), "adr-docsts-의-옵션")
    assert.equal(slugify("PR 크기 (예외)"), "pr-크기-예외")
  })

  test("번호를 붙인 앵커와 겹치는 뒤 제목은 번호를 하나 더 붙인다", () => {
    assert.deepEqual([...anchorsOf("# foo\n# foo\n# foo-1\n# foo\n")].sort(), ["foo", "foo-1", "foo-1-1", "foo-2"])
  })

  test("중복 제목은 -1 을 붙이고 코드 블록 안 제목은 뺀다", () => {
    const anchors = anchorsOf("# 절\n\n## 절\n\n```\n# 안\n```\n")
    assert.deepEqual([...anchors].sort(), ["절", "절-1"])
  })

  test("식별자 세 꼴", () => {
    assert.deepEqual(parseAdrName("007-use-cloud.md"), { kind: "number", id: "ADR-007" })
    assert.deepEqual(parseAdrName("ADR-M01-money.md"), { kind: "area", id: "ADR-M01" })
    assert.deepEqual(parseAdrName("ADR-20261007-slug-a.md"), { kind: "date", id: "ADR-20261007 / slug-a", date: "ADR-20261007" })
    assert.equal(parseAdrName("INDEX.md"), null)
  })

  test("저장소에 없는 꼴은 찾지 않는다", () => {
    const re = new RegExp(idPattern(new Set(["area"]))!, "g")
    assert.deepEqual("ADR-M01 와 ADR-003".match(re), ["ADR-M01"])
  })

  test("빈 절은 없음 한 줄이다", () => {
    const text = renderIndex([{ id: "ADR-001", link: "001-a.md", title: "가", status: "accepted", replacedBy: [] }])
    assert.match(text, /## 대체됨\n\n없음\n$/)
    assert.match(text, /\| \[ADR-001\]\(001-a\.md\) \| 가 \| accepted \| - \|/)
  })
})

describe("BROKEN_LINK", () => {
  test("없는 파일, 이미지, 참조 정의를 낸다. 코드 블록·코드 스팬 안은 통과한다", () => {
    const root = repo({
      "README.md": "[없음](missing.md)\n\n![그림](img/none.png)\n\n[ref]: gone.md\n\n`[코드](x.md)`\n\n```\n[블록](y.md)\n```\n\n[밖](https://example.com) [루트](/abs.md) [메일](mailto:a@b.c)\n",
    })
    const r = run(root, "check")
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, ["README.md:1: BROKEN_LINK missing.md", "README.md:3: BROKEN_LINK img/none.png", "README.md:5: BROKEN_LINK gone.md"])
    assert.match(r.err, /검사한 Markdown: 1개, ADR 폴더: 0개\n$/)
    assert.match(r.err, /ADR 폴더를 찾지 못해/)
  })

  test("대상 안의 짝이 맞는 괄호는 경로의 일부다", () => {
    const root = repo({ "docs/guide(v2).md": "# 가\n", "README.md": '[가이드](docs/guide(v2).md) [제목](<docs/guide(v2).md> "t") [깨짐](docs/none(v2).md)\n' })
    assert.deepEqual(run(root, "check").out, ["README.md:1: BROKEN_LINK docs/none(v2).md"])
  })

  test("대상이 있으면 0 이다", () => {
    const root = repo({ "README.md": "[가이드](docs/guide.md)\n", "docs/guide.md": "# 가이드\n" })
    assert.deepEqual(run(root, "check"), { code: 0, out: [], err: "ADR 폴더를 찾지 못해 ADR 검사를 건너뛴다: docs/adr\n검사한 Markdown: 2개, ADR 폴더: 0개\n" })
  })
})

describe("docs-audit 문서 구조 검사", () => {
  const overlayPath = ".claude/docs-audit-overlay.md"
  const enabled = "| 고아 문서 검사 | `켜기` |\n| README 누락 검사 | `켜기` |\n"

  test("기본값과 기존 호출의 출력과 종료 코드를 유지한다", () => {
    const root = repo({ "README.md": "# 문서\n", "orphan.md": "# 고아 문서\n" })
    const baseline = run(root, "check")
    assert.equal(baseline.code, 0)
    assert.deepEqual(run(root, "check", "--docs-audit"), baseline)
    write(root, { [overlayPath]: enabled })
    assert.deepEqual(run(root, "check", "--scope", "orphan.md").out, [])
  })

  test("파일명과 코드 예시는 링크가 아니며 자기 링크만 있는 문서도 고아다", () => {
    const root = repo({
      [overlayPath]: enabled,
      "README.md": "# 문서\n\n[연결](linked.md)\n\norphan.md를 설명한다.\n\n`[예](orphan.md)`\n\n```md\n[예](orphan.md)\n```\n",
      "linked.md": "# 연결 문서\n",
      "orphan.md": "# 고아 문서\n\n[자기](orphan.md)\n",
    })
    const result = run(root, "check", "--docs-audit")
    assert.equal(result.code, 1)
    assert.deepEqual(result.out, ["README.md:1: README_MISSING orphan.md", "orphan.md:1: ORPHAN_DOC 다른 문서에서 이 문서로 오는 링크가 없다"])
    assert.deepEqual(run(root, "check", "--scope", "README.md", "--docs-audit").out, result.out.slice(0, 1))

    write(root, { "README.md": "# 문서\n\n[연결](linked.md) [연결](orphan.md)\n" })
    const clean = run(root, "check", "--docs-audit")
    assert.equal(clean.code, 0, clean.err)
    assert.deepEqual(clean.out, [])
  })

  test("참조 정의만 있는 문서는 누락되며 깨진 참조 정의는 기존 검사에서 찾는다", () => {
    const root = repo({
      [overlayPath]: enabled,
      "README.md": "# 문서\n\n[unused]: orphan.md\n[broken]: missing.md\n",
      "orphan.md": "# 고아 문서\n",
    })
    assert.deepEqual(run(root, "check").out, ["README.md:4: BROKEN_LINK missing.md"])
    const result = run(root, "check", "--docs-audit")
    assert.equal(result.code, 1)
    assert.deepEqual(result.out, ["README.md:1: README_MISSING orphan.md", "README.md:4: BROKEN_LINK missing.md", "orphan.md:1: ORPHAN_DOC 다른 문서에서 이 문서로 오는 링크가 없다"])
  })

  test("본문의 완전·축약·단축 참조를 풀고 인라인 링크와 이스케이프를 구별한다", () => {
    const root = repo({
      [overlayPath]: enabled,
      "README.md": [
        "# 문서",
        "",
        "[링크][FULL label] [collapsed][] [Shortcut] [same](inline.md) \\[escaped]",
        "",
        "[full  label]: full.md",
        "[COLLAPSED]: collapsed.md",
        "[shortcut]: shortcut.md",
        "[same]: unused.md",
        "[escaped]: unused.md",
      ].join("\n"),
      "full.md": "# 완전 참조\n",
      "collapsed.md": "# 축약 참조\n",
      "shortcut.md": "# 단축 참조\n",
      "inline.md": "# 인라인\n",
      "unused.md": "# 고아 문서\n",
    })
    assert.deepEqual(run(root, "check", "--docs-audit").out, ["README.md:1: README_MISSING unused.md", "unused.md:1: ORPHAN_DOC 다른 문서에서 이 문서로 오는 링크가 없다"])
  })

  test("이미지를 감싼 문서 링크를 세고 기존 깨진 이미지 발견은 유지한다", () => {
    const root = repo({
      [overlayPath]: enabled,
      "README.md": "# 문서\n\n[![가이드](https://example.com/badge.svg)](guide.md)\n",
      "guide.md": "# 가이드\n",
    })
    const clean = run(root, "check", "--docs-audit")
    assert.equal(clean.code, 0, clean.err)
    assert.deepEqual(clean.out, [])

    write(root, { "README.md": "# 문서\n\n[![가이드](missing.svg)](guide.md)\n" })
    const baseline = run(root, "check")
    assert.equal(baseline.code, 1)
    assert.deepEqual(baseline.out, ["README.md:3: BROKEN_LINK missing.svg"])
    assert.deepEqual(run(root, "check", "--docs-audit"), baseline)
  })

  test("Git 무시 경로와 제외 폴더의 문서는 발견과 링크 출처에서 모두 뺀다", () => {
    const root = repo({
      "README.md": "# 문서\n",
      "docs/INDEX.md": "# 색인\n",
      "docs/CLAUDE.md": "# 지침\n",
      "docs/AGENTS.md": "# 지침\n",
      [overlayPath]: `${enabled}| 문서 검사 제외 폴더 | \`k8s-in-action\`, \`vendor\` |\n[초안](/draft.md)\n`,
      "docs/.claude/note.md": "[초안](/draft.md)\n",
      "docs/.codex/note.md": "[초안](/draft.md)\n",
      "docs/.agents/note.md": "[초안](/draft.md)\n",
      "docs/node_modules/note.md": "[초안](/draft.md)\n",
      "docs/k8s-in-action/note.md": "[초안](/draft.md)\n",
      "vendor/note.md": "[초안](/draft.md)\n",
      ".gitignore": ".board/\n",
    })
    write(root, { ".board/state.md": "[초안](/draft.md)\n", "draft.md": "# 커밋 전 초안\n" })
    assert.deepEqual(run(root, "check", "--docs-audit").out, ["README.md:1: README_MISSING draft.md", "draft.md:1: ORPHAN_DOC 다른 문서에서 이 문서로 오는 링크가 없다"])
  })

  test("감사 범위 밖의 링크도 읽고 하위 프로젝트에서 검사별로 설정을 덮는다", () => {
    const root = repo({
      [overlayPath]: enabled,
      "frontend/.claude/docs-audit-overlay.md": "| README 누락 검사 | `끄기` |\n",
      "frontend/docs/README.md": "# 문서\n",
      "frontend/docs/a file.md": "# 연결 문서\n",
      "outside/INDEX.md": "[연결](/frontend/docs/a%20file.md#연결-문서)\n",
    })
    const result = run(root, "check", "--scope", "frontend/docs", "--docs-audit")
    assert.equal(result.code, 0, result.err)
    assert.deepEqual(result.out, [])
    assert.deepEqual(run(root, "check", "--docs-audit").out, ["frontend/docs/README.md:1: README_MISSING a file.md"])
  })
})

describe("Markdown 꼴", () => {
  test("각주, 들여 쓴 펜스, setext 제목, HTML 앵커, 단축 참조 링크", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "a.md": '제목\n===\n\n<a id="Custom"></a>\n',
      "README.md": [
        "본문[^1] 과 [ADR-001] 을 본다.",
        "",
        "[^1]: 각주 설명이다.",
        "[ADR-001]: docs/adr/001-a.md",
        "",
        "- 목록",
        "",
        "      ```",
        "      [안](nope.md)",
        "      ```",
        "",
        "[가](a.md#제목) [나](a.md#custom)",
      ].join("\n"),
    })
    const r = run(root, "check")
    assert.deepEqual(r.out, [])
    assert.equal(r.code, 0)
  })

  test("들여 쓴 코드 블록과 여러 줄 코드 스팬 안은 보지 않는다. 목록 안 들여쓴 줄은 본문이다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "README.md": ["문단", "", "    [example](missing.md) ADR-001", "", "앞 `", "[span](missing2.md) ADR-001", "` 뒤", "", "- 목록", "", "    [이어짐](missing3.md)"].join("\n"),
    })
    const r = run(root, "check")
    assert.deepEqual(r.out, ["README.md:11: BROKEN_LINK missing3.md"])
  })

  test("대소문자가 다른 링크는 대소문자를 가리지 않는 파일 시스템에서도 깨진 링크다", () => {
    const root = repo({ "Guide.md": "# 가\n", "README.md": "[가이드](guide.md)\n" })
    assert.deepEqual(run(root, "check").out, ["README.md:1: BROKEN_LINK guide.md"])
  })

  test("파일 이름 비교는 한글 조합형 차이를 NFC 로 맞추고 대소문자는 가린다", () => {
    const nfd = "038-결정.md".normalize("NFD")
    const names = new Set([nfd.normalize("NFC"), "Guide.md"])
    assert.equal(hasEntry(names, "038-결정.md"), true)
    assert.equal(hasEntry(names, nfd), true)
    assert.equal(hasEntry(names, "guide.md"), false)
    assert.equal(hasEntry(names, "038-결론.md"), false)
  })

  test("조합형 이름의 파일을 완성형 링크로 가리키면 macOS 에서 깨진 링크가 아니다", { skip: process.platform !== "darwin" && "macOS 파일 시스템만 이름의 정규화 차이를 같은 파일로 연다" }, () => {
    const name = "038-결정.md"
    const root = repo({ "README.md": `[결정](docs/${name})\n`, [`docs/${name.normalize("NFD")}`]: "# 결정\n" })
    const r = run(root, "check")
    assert.deepEqual(
      r.out.filter((line) => line.includes("BROKEN_LINK")),
      [],
    )
    assert.doesNotMatch(r.err, /LINK_NOT_NFC/)
  })

  test("조합형 글자를 담은 링크는 LINK_NOT_NFC 로 따로 경고한다", () => {
    const nfd = "038-결정.md".normalize("NFD")
    const root = repo({ "README.md": `[결정](docs/${nfd})\n`, [`docs/${nfd}`]: "# 결정\n" })
    const r = run(root, "check")
    assert.deepEqual(
      r.out.filter((line) => line.includes("BROKEN_LINK")),
      [],
    )
    assert.match(r.err, /경고: README\.md:1: LINK_NOT_NFC docs\//)
  })

  test("완성형 링크는 LINK_NOT_NFC 경고를 내지 않는다", () => {
    const root = repo({ "README.md": "[결정](docs/038-결정.md)\n", "docs/038-결정.md": "# 결정\n" })
    assert.doesNotMatch(run(root, "check").err, /LINK_NOT_NFC/)
  })

  test("파이프로 받아도 큰 출력이 잘리지 않는다", () => {
    const body = Array.from({ length: 3000 }, (_, i) => `[깨짐](missing-${i}-${"x".repeat(20)}.md)`).join("\n")
    const root = repo({ "README.md": `${body}\n` })
    const r = run(root, "check")
    assert.equal(r.out.length, 3000)
    assert.equal(r.code, 1)
  })
})

describe("BROKEN_ANCHOR", () => {
  test("한글 앵커, 중복 제목 -1, 퍼센트 인코딩은 통과하고 없는 앵커는 낸다", () => {
    const root = repo({
      "docs/a.md": "# 대체한 뒤 검사\n\n## 절\n\n## 절\n",
      "README.md": "[가](docs/a.md#대체한-뒤-검사) [나](docs/a.md#절-1) [다](docs/a.md#%EB%8C%80%EC%B2%B4%ED%95%9C-%EB%92%A4-%EA%B2%80%EC%82%AC)\n[라](docs/a.md#없는-절)\n[마](#여기)\n\n## 여기\n",
    })
    const r = run(root, "check")
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, ["README.md:2: BROKEN_ANCHOR docs/a.md#없는-절"])
  })
})

describe("AMBIGUOUS_ANCHOR", () => {
  test("같은 이름 제목으로 가는 앵커 링크는 stderr 경고이고 종료 코드는 0 이다", () => {
    const root = repo({
      "docs/a.md": "# 문서\n\n## 절\n\n## 절\n\n## 유일\n",
      "README.md": "[가](docs/a.md#절) [나](docs/a.md#절-1) [다](docs/a.md#유일)\n",
    })
    const r = run(root, "check")
    assert.equal(r.code, 0)
    assert.deepEqual(r.out, [])
    const warned = r.err.split("\n").filter((l) => l.startsWith("경고:"))
    assert.equal(warned.length, 2, r.err)
    assert.ok(warned[0].includes("README.md:1: AMBIGUOUS_ANCHOR docs/a.md#절 "))
    assert.ok(warned[1].includes("AMBIGUOUS_ANCHOR docs/a.md#절-1 "))
  })
})

describe("ADR_UNLINKED", () => {
  const files = {
    "docs/adr/001-a.md": adr("ADR-001", "가"),
    "docs/adr/002-b.md": adr("ADR-002", "나", "- **맥락**: ADR-001 을 이어받는다\n"),
    "modules/api/docs/adr/001-x.md": adr("ADR-001", "모듈 가"),
    "modules/api/docs/note.md": "ADR-001 을 본다\n",
    "README.md": "[ADR-001](docs/adr/001-a.md) 와 `ADR-002` 는 통과\nADR-002 는 위반, ADR-099 도 위반\n",
    "docs/features/x/tasks/plan/phase-01.md": "ADR-001 은 계획서라 통과\n",
    "docs/plan012-old/note.md": "ADR-001 도 계획서다\n",
  }

  test("본문 식별자에 후보를 붙이고 같은 폴더 후보가 앞에 온다", () => {
    const root = repo(files)
    const r = run(root, "check", "--adr-dir", "docs/adr", "--adr-dir", "modules/*/docs/adr")
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, [
      "README.md:2: ADR_UNLINKED ADR-002 → 후보: docs/adr/002-b.md",
      "README.md:2: ADR_UNLINKED ADR-099 → 후보 없음",
      "docs/adr/002-b.md:4: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-a.md, modules/api/docs/adr/001-x.md",
      "modules/api/docs/note.md:1: ADR_UNLINKED ADR-001 → 후보: modules/api/docs/adr/001-x.md, docs/adr/001-a.md",
    ])
    assert.match(r.err, /ADR 폴더: 2개/)
  })

  test("check 는 파일을 고치지 않는다", () => {
    const root = repo(files)
    const before = git(root, "status", "--porcelain")
    run(root, "check", "--adr-dir", "docs/adr", "--adr-dir", "modules/*/docs/adr")
    run(root, "check", "--index", "generated")
    assert.equal(git(root, "status", "--porcelain"), before)
  })

  test("영역 글자 꼴과 날짜 꼴, 날짜 꼴 제목 줄", () => {
    const root = repo({
      "docs/adr/ADR-M01-money.md": adr("ADR-M01", "돈"),
      "docs/adr/ADR-20261007-alpha.md": "## ADR-20261007 / alpha: 가\n\n- **status**: `accepted`\n",
      "docs/adr/ADR-20261007-beta.md": "## ADR-20261007 / beta: 나\n\n- **status**: `accepted`\n",
      "README.md": "ADR-M01 과 ADR-20261007 / beta, ADR-20261007 을 적었다. ADR-003 은 이 저장소 꼴이 아니다\n",
    })
    const r = run(root, "check")
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, [
      "README.md:1: ADR_UNLINKED ADR-M01 → 후보: docs/adr/ADR-M01-money.md",
      "README.md:1: ADR_UNLINKED ADR-20261007 / beta → 후보: docs/adr/ADR-20261007-beta.md",
      "README.md:1: ADR_UNLINKED ADR-20261007 → 후보: docs/adr/ADR-20261007-alpha.md, docs/adr/ADR-20261007-beta.md",
    ])
  })
})

describe("ADR_DUPLICATE 와 ADR_PLACEMENT", () => {
  test("한 폴더에 같은 번호 둘은 중복이다. 다른 폴더의 같은 번호는 아니다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/001-b.md": adr("ADR-001", "나"),
      "modules/m/docs/adr/001-c.md": adr("ADR-001", "다"),
    })
    const r = run(root, "check", "--adr-dir", "docs/adr", "--adr-dir", "modules/*/docs/adr")
    assert.deepEqual(r.out, ["docs/adr/001-b.md:1: ADR_DUPLICATE ADR-001 가 docs/adr/001-a.md 와 겹친다"])
    assert.equal(r.code, 1)
  })

  test("대체됨이 폴더 밖이면 위반이고 --flat 이면 통과한다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가", "", "superseded"),
      "docs/adr/superseded/002-b.md": adr("ADR-002", "나"),
    })
    const r = run(root, "check")
    assert.deepEqual(r.out, [
      "docs/adr/001-a.md:3: ADR_PLACEMENT 보관 상태인 ADR 은 docs/adr/superseded/ 로 옮긴다",
      "docs/adr/superseded/002-b.md:3: ADR_PLACEMENT superseded/ 아래 ADR 의 status 는 superseded 또는 retired 여야 한다 (현재: accepted)",
    ])
    assert.equal(run(root, "check", "--flat").code, 0)
  })

  test("지정한 폴더에 대체·퇴역한 ADR 을 보관한다", () => {
    const root = repo({
      "docs/adr/archive/001-a.md": adr("ADR-001", "대체된 결정", "", "superseded"),
      "docs/adr/archive/002-b.md": adr("ADR-002", "퇴역한 결정", "", "retired"),
      "docs/adr/003-c.md": adr("ADR-003", "현행 결정"),
    })
    const args = ["--archive-dir-name", "archive"]
    assert.equal(run(root, "check", ...args).code, 0)
    assert.equal(run(root, "check").code, 1)

    write(root, {
      "docs/adr/archive-old/004-d.md": adr("ADR-004", "폴더 밖 퇴역", "", "retired"),
      "docs/adr/archive/005-e.md": adr("ADR-005", "폴더 안 현행"),
    })
    const r = run(root, "check", ...args)
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, [
      "docs/adr/archive-old/004-d.md:3: ADR_PLACEMENT 보관 상태인 ADR 은 docs/adr/archive/ 로 옮긴다",
      "docs/adr/archive/005-e.md:3: ADR_PLACEMENT archive/ 아래 ADR 의 status 는 superseded 또는 retired 여야 한다 (현재: accepted)",
    ])
    assert.equal(run(root, "check", ...args, "--flat").code, 0)
  })

  test("보관 폴더는 이름 한 층만 받는다", () => {
    const root = repo({})
    for (const name of ["", ".", "..", "docs/archive", "docs\\archive"]) {
      assert.equal(run(root, "check", "--archive-dir-name", name).code, 2, name)
    }
  })
})

describe("루트 plan 오버레이의 ADR 값", () => {
  const overlay = (rows: string) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows}`

  test("ADR 폴더 행이 있으면 인자 없이 그 폴더들을 검사하고, --adr-dir 를 주면 인자가 앞선다", () => {
    const root = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `modules/*/docs/adr` |\n"),
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "modules/m/docs/adr/001-b.md": adr("ADR-001", "나"),
      "modules/m/docs/adr/001-c.md": adr("ADR-001", "다"),
    })
    const r = run(root, "check")
    assert.deepEqual(r.out, ["modules/m/docs/adr/001-c.md:1: ADR_DUPLICATE ADR-001 가 modules/m/docs/adr/001-b.md 와 겹친다"])
    assert.match(r.err, /ADR 폴더: 2개/)
    const only = run(root, "check", "--adr-dir", "docs/adr")
    assert.equal(only.code, 0, only.out.join("\n"))
    assert.match(only.err, /ADR 폴더: 1개/)
  })

  test("ADR 대체 배치가 archive/ 폴더면 인자 없이 그 보관 폴더로 위치를 보고, 폴더 없음이면 위치 검사를 건너뛴다", () => {
    const files = {
      "docs/adr/archive/001-a.md": adr("ADR-001", "대체된 결정", "", "superseded"),
      "docs/adr/002-b.md": adr("ADR-002", "현행 결정"),
    }
    const archived = repo({ ...files, ".claude/plan-overlay.md": overlay("| ADR 대체 배치 | `archive/` 폴더 |\n") })
    assert.equal(run(archived, "check").code, 0)
    assert.equal(run(archived, "check", "--archive-dir-name", "superseded").code, 1)

    const flat = repo({ ...files, ".claude/plan-overlay.md": overlay("| ADR 대체 배치 | 폴더 없음 |\n") })
    assert.equal(run(flat, "check").code, 0)
  })

  test("ADR 색인 생성이 한다면 인자 없이 색인을 생성 모드로 보고, write-index 는 오버레이의 보관 이름으로 쓴다", () => {
    const root = repo({
      ".claude/plan-overlay.md": overlay("| ADR 색인 생성 | 한다 |\n| ADR 대체 배치 | `archive/` 폴더 |\n"),
      "docs/adr/archive/001-a.md": adr("ADR-001", "대체", "", "superseded"),
      "docs/adr/002-b.md": adr("ADR-002", "현행"),
      "docs/adr/INDEX.md": "# ADR 목록\n\n- [ADR-001](archive/001-a.md)\n- [ADR-002](002-b.md)\n",
    })
    // 직접 쓴 색인은 식별자 집합은 맞지만 생성 결과와 글자가 다르다
    assert.deepEqual(run(root, "check", "--index", "ids").out, [])
    const stale = run(root, "check")
    assert.equal(stale.code, 1)
    assert.match(stale.out.join("\n"), /INDEX_STALE/)

    assert.equal(run(root, "write-index").code, 0)
    assert.match(readFileSync(join(root, "docs/adr/INDEX.md"), "utf8"), /## 대체됨[\s\S]*\[ADR-001\]\(archive\/001-a\.md\)/)
    assert.equal(run(root, "check").code, 0)
  })

  test("하위 프로젝트 오버레이의 ADR 값은 읽지 않는다", () => {
    const root = repo({
      "modules/m/.claude/plan-overlay.md": overlay("| ADR 대체 배치 | 폴더 없음 |\n"),
      "docs/adr/001-a.md": adr("ADR-001", "가", "", "superseded"),
    })
    assert.equal(run(root, "check").code, 1)
  })

  test("오버레이 값의 형식이 틀리면 실행하지 못한 것(종료 코드 2)으로 끝난다", () => {
    for (const row of ["| ADR 대체 배치 | archive 폴더 |\n", "| ADR 대체 배치 | `docs/archive/` 폴더 |\n", "| ADR 색인 생성 | 가끔 |\n"]) {
      const r = run(repo({ ".claude/plan-overlay.md": overlay(row) }), "check")
      assert.equal(r.code, 2, row)
      assert.match(r.err, /plan-overlay\.md/)
    }
  })
})

describe("색인 생성", () => {
  const files = {
    "docs/adr/superseded/001-a.md": adr("ADR-001", "처음 결정", "- **대체된 부분**: 전체를 [analysis-api ADR-003](../003-c.md) 가 바꿨다.\n", "superseded"),
    "docs/adr/002-b.md": adr("ADR-002", "일부 대체 | 파이프", "- **대체된 부분**: 한 줄은\n  [ADR-003](003-c.md) 이 바꿨다. [설명](../../README.md)\n"),
    "docs/adr/003-c.md": adr("ADR-003", "새 결정", "- **대체**: [ADR-001](superseded/001-a.md) 전체, [ADR-002](002-b.md) 한 줄\n"),
    "README.md": "# 저장소\n",
  }
  const expected = [
    "# ADR 목록",
    "",
    "결정이 필요하면 이 목록을 먼저 읽고 필요한 파일만 연다. 이 파일은 plan 스킬의 `adr-docs.ts write-index` 가 만든다. 직접 고치지 않는다.",
    "",
    "## 현행",
    "",
    "| 번호 | 결정 | 상태 | 대체 관계 |",
    "| --- | --- | --- | --- |",
    "| [ADR-002](002-b.md) | 일부 대체 \\| 파이프 | accepted | [ADR-003](003-c.md) |",
    "| [ADR-003](003-c.md) | 새 결정 | accepted | - |",
    "",
    "## 대체됨",
    "",
    "| 번호 | 결정 | 상태 | 대체 관계 |",
    "| --- | --- | --- | --- |",
    "| [ADR-001](superseded/001-a.md) | 처음 결정 | superseded | [ADR-003](003-c.md) |",
    "",
  ].join("\n")

  test("두 표와 접두 링크 글의 대체 관계, 다시 돌리면 쓰지 않는다", () => {
    const root = repo(files)
    const w = run(root, "write-index")
    assert.equal(w.code, 0, w.err)
    const index = join(root, "docs/adr/INDEX.md")
    assert.equal(readFileSync(index, "utf8"), expected)
    assert.deepEqual(run(root, "check", "--index", "generated").out, [])
    assert.equal(run(root, "check", "--index", "generated").code, 0)

    // 읽기 전용으로 막아 두면 다시 쓰려 할 때 2 로 끝난다. mtime 해상도에 기대지 않는다
    chmodSync(index, 0o444)
    assert.equal(run(root, "write-index").code, 0)
    chmodSync(index, 0o644)
  })

  test("색인 생성과 검사가 같은 보관 이름과 상태를 쓴다", () => {
    const root = repo({
      "docs/adr/archive/001-a.md": adr("ADR-001", "퇴역", "", "retired"),
      "docs/adr/archive/002-b.md": adr("ADR-002", "대체", "", "superseded"),
      "docs/adr/archive/003-c.md": adr("ADR-003", "위치 검사에서 걸리는 결정"),
      "docs/adr/004-d.md": adr("ADR-004", "현행"),
    })
    const args = ["--archive-dir-name", "archive", "--index", "generated"]
    assert.equal(run(root, "write-index", ...args).code, 0)
    const text = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
    const [current, archived] = text.split("## 대체됨\n")
    assert.match(current, /\[ADR-004\]/)
    for (const id of ["ADR-001", "ADR-002", "ADR-003"]) {
      assert.ok(archived.includes(`[${id}]`))
      assert.ok(!current.includes(`[${id}]`))
    }
    const r = run(root, "check", ...args)
    assert.deepEqual(r.out, ["docs/adr/archive/003-c.md:3: ADR_PLACEMENT archive/ 아래 ADR 의 status 는 superseded 또는 retired 여야 한다 (현재: accepted)"])
    assert.ok(run(root, "check", "--index", "generated").out.some((line) => line.includes("INDEX_STALE")))
    assert.equal(run(root, "write-index", ...args, "--flat").code, 0)
    assert.equal(run(root, "check", ...args, "--flat").code, 0)
    const flat = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
    assert.ok(flat.split("## 대체됨\n")[0].includes("[ADR-003]"))
  })

  test("다른 ADR 폴더의 대체 관계는 접두와 함께 적고, 같은 폴더는 번호만 적는다", () => {
    const root = repo({
      "README.md": "# 가\n",
      "docs/adr/001-a.md": adr(
        "ADR-001",
        "가",
        "- **대체된 부분**: [ADR-002](002-b.md), [ADR-001](../../modules/api/docs/adr/001-x.md), [analysis-api ADR-002](../../modules/api/docs/adr/002-y.md)\n",
      ),
      "docs/adr/002-b.md": adr("ADR-002", "나", "- **대체**: [ADR-001](001-a.md) 일부\n"),
      "modules/api/docs/adr/001-x.md": adr("ADR-001", "다", "- **대체**: [ADR-001](../../../../docs/adr/001-a.md) 일부\n"),
      "modules/api/docs/adr/002-y.md": adr("ADR-002", "라", "- **대체**: [ADR-001](../../../../docs/adr/001-a.md) 일부\n"),
    })
    assert.equal(run(root, "write-index", "--adr-dir", "docs/adr", "--adr-dir", "modules/*/docs/adr").code, 0)
    const text = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
    assert.match(
      text,
      /\| \[ADR-001\]\(001-a\.md\) \| 가 \| accepted \| \[ADR-002\]\(002-b\.md\), \[api ADR-001\]\(\.\.\/\.\.\/modules\/api\/docs\/adr\/001-x\.md\), \[analysis-api ADR-002\]\(\.\.\/\.\.\/modules\/api\/docs\/adr\/002-y\.md\) \|/,
    )
    assert.equal(run(root, "check", "--index", "generated", "--adr-dir", "docs/adr", "--adr-dir", "modules/*/docs/adr").code, 0)
  })

  test("새 최상위 제목과 기존 둘째 수준 제목을 같은 색인에 옮긴다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "기존 결정"),
      "docs/adr/002-b.md": "# ADR-002: ADR-001 을 [README](../../README.md) 대로 되돌린다\n\n- **status**: `accepted`\n",
      "README.md": "# 가\n",
    })
    assert.equal(run(root, "write-index").code, 0)
    const index = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
    assert.ok(index.includes("| [ADR-001](001-a.md) | 기존 결정 | accepted |"))
    assert.ok(index.includes("| [ADR-002](002-b.md) | ADR-001 을 README 대로 되돌린다 | accepted |"))
    const r = run(root, "check", "--index", "generated")
    assert.deepEqual(r.out, [])
    assert.equal(r.code, 0)
  })

  test("제목 안 링크는 링크 글만 색인에 옮긴다", () => {
    const root = repo({ "README.md": "# 가\n", "docs/adr/superseded/001-a.md": "## ADR-001: [설명](../../../README.md) 을 따른다\n\n- **status**: `superseded`\n" })
    run(root, "write-index")
    assert.match(readFileSync(join(root, "docs/adr/INDEX.md"), "utf8"), /\| \[ADR-001\]\(superseded\/001-a\.md\) \| 설명 을 따른다 \| superseded \| - \|/)
    assert.equal(run(root, "check", "--index", "generated").code, 0)
  })

  test("「대체된 부분」 뒤 빈 줄과 일반 문단의 링크는 대체 관계가 아니다", () => {
    const root = repo({
      "docs/adr/001-a.md": "## ADR-001: 가\n\n- **status**: `superseded`\n- **대체된 부분**: [ADR-002](002-b.md)\n\n참고: [ADR-003](003-c.md)\n",
      "docs/adr/002-b.md": adr("ADR-002", "나"),
      "docs/adr/003-c.md": adr("ADR-003", "다"),
    })
    run(root, "write-index")
    const text = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
    assert.match(text, /\| superseded \| \[ADR-002\]\(002-b\.md\) \|/)
  })

  test("직접 고친 색인과 없는 색인은 INDEX_STALE 이다", () => {
    const root = repo(files)
    let r = run(root, "check", "--index", "generated")
    assert.deepEqual(r.out, ["docs/adr/INDEX.md:1: INDEX_STALE INDEX.md 가 없다. write-index 를 돌린다"])
    assert.equal(r.code, 1)
    run(root, "write-index")
    const index = join(root, "docs/adr/INDEX.md")
    writeFileSync(index, readFileSync(index, "utf8").replace("새 결정", "고친 결정"))
    r = run(root, "check", "--index", "generated")
    assert.deepEqual(r.out, ["docs/adr/INDEX.md:1: INDEX_STALE write-index 결과와 다르다. write-index 를 돌린다"])
  })

  test("ADR 폴더가 없으면 write-index 는 2 다", () => {
    const root = repo({ "README.md": "# 가\n" })
    assert.equal(run(root, "write-index").code, 2)
  })
})

describe("INDEX_DESYNC (--index ids)", () => {
  test("목록형·표형·파일 이름 링크 글을 받고 누락과 남는 등재를 낸다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/002-b.md": adr("ADR-002", "나"),
      "docs/adr/superseded/003-c.md": adr("ADR-003", "다", "", "superseded"),
      "docs/adr/004-d.md": adr("ADR-004", "라"),
      "docs/adr/INDEX.md":
        "# 목록\n\n- [ADR-001](001-a.md): 가\n\n| [002-b.md](002-b.md) | 나 |\n| --- | --- |\n| [ADR-003](superseded/003-c.md) | 다 |\n\n- ADR-004 링크 없는 줄\n- [ADR-009](009-gone.md): 없다\n",
    })
    const r = run(root, "check")
    assert.equal(r.code, 1)
    assert.deepEqual(
      r.out.filter((l) => !l.includes("ADR_UNLINKED")),
      ["docs/adr/INDEX.md:1: INDEX_DESYNC 색인에 없다: ADR-004", "docs/adr/INDEX.md:1: INDEX_DESYNC 파일이 없는 등재: ADR-009", "docs/adr/INDEX.md:10: BROKEN_LINK 009-gone.md"],
    )
  })

  test("영역 글자 꼴과 날짜 꼴 색인, INDEX.md 가 없는 폴더는 통과한다", () => {
    const root = repo({
      "docs/adr/ADR-M01-a.md": adr("ADR-M01", "가"),
      "docs/adr/ADR-20261007-b.md": "## ADR-20261007 / b: 나\n",
      "docs/adr/INDEX.md": "- [ADR-M01](ADR-M01-a.md)\n- [ADR-20261007 / b](ADR-20261007-b.md)\n",
      "frontend/docs/adr/ADR-F01-x.md": adr("ADR-F01", "다"),
    })
    const r = run(root, "check", "--adr-dir", "docs/adr", "--adr-dir", "*/docs/adr")
    assert.deepEqual(r.out, [])
    assert.equal(r.code, 0)
  })
})

describe("관심사 하나와 대체 참조", () => {
  const warned = (err: string) => err.split("\n").filter((l) => l.startsWith("경고:"))

  test("제목의 「~고,」 만 결정 둘을 이은 꼴로 본다", () => {
    assert.equal(joinedTitle("보드를 잠그고, 지문으로 거절한다"), "잠그고,")
    assert.equal(joinedTitle("훅 정의는 스킬 아래에 두고 매니페스트로 가리킨다"), null)
    assert.equal(joinedTitle("링크와 앵커를 검사한다"), null)
    assert.equal(joinedTitle("참고, 경고 표시를 둔다"), null)
    assert.equal(joinedTitle("`a 하고, b` 를 쓴다"), null)
  })

  test("대체한 ADR 이 원본을 링크하지 않으면 ADR_BACKLINK 로 실패한다", () => {
    const files = {
      "docs/adr/superseded/001-a.md": adr("ADR-001", "처음", "- **대체된 부분**: 전체를 [ADR-002](../002-b.md) 가 바꿨다.\n", "superseded"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정"),
    }
    let root = repo(files)
    let r = run(root, "check")
    assert.deepEqual(r.out, ["docs/adr/002-b.md:1: ADR_BACKLINK ADR-001 (docs/adr/superseded/001-a.md) 를 대체했는데 링크가 없다. 대체한 원본을 링크한다"])
    assert.equal(r.code, 1)

    root = repo({ ...files, "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](superseded/001-a.md)\n") })
    r = run(root, "check")
    assert.deepEqual(r.out, [])
    assert.equal(r.code, 0)
  })

  test("대체된 쪽만 바꾼 PR 도 ADR_BACKLINK 를 바뀐 쪽으로 센다", () => {
    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "처음"), "docs/adr/002-b.md": adr("ADR-002", "새 결정") })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/001-a.md": adr("ADR-001", "처음", "- **대체된 부분**: 한 줄을 [ADR-002](002-b.md) 가 바꿨다.\n") })
    const r = run(root, "check", "--changed-since", "main")
    assert.equal(r.out[0], "docs/adr/002-b.md:1: ADR_BACKLINK ADR-001 (docs/adr/001-a.md) 를 대체했는데 링크가 없다. 대체한 원본을 링크한다")
    assert.equal(r.code, 1)
  })

  test("제목 꼴, 대체된 ADR 참조, 겹친 부분 대체는 경고이고 종료 코드는 0 이다", () => {
    const root = repo({
      "docs/adr/superseded/001-a.md": adr("ADR-001", "옛 결정을 하고, 저것도 한다", "- **대체된 부분**: 전체를 [ADR-003](../003-c.md) 가 바꿨다.\n", "superseded"),
      "docs/adr/002-b.md": adr("ADR-002", "보드를 잠그고, 지문으로 거절한다", "- **대체된 부분**: [ADR-003](003-c.md) 와 [ADR-004](004-d.md) 가 일부씩 바꿨다.\n"),
      "docs/adr/003-c.md": adr("ADR-003", "새 결정", "- **대체**: [ADR-001](superseded/001-a.md), [ADR-002](002-b.md)\n"),
      "docs/adr/004-d.md": adr("ADR-004", "또 다른 결정", "- **대체**: [ADR-002](002-b.md)\n"),
      "docs/adr/INDEX.md": "- [ADR-001](superseded/001-a.md)\n- [ADR-002](002-b.md)\n- [ADR-003](003-c.md)\n- [ADR-004](004-d.md)\n",
      "docs/guide.md": "지금 규칙은 [ADR-001](adr/superseded/001-a.md) 을 따른다.\n",
      "CHANGELOG.md": "- [ADR-001](docs/adr/superseded/001-a.md) 을 더했다.\n",
      "plan042/task.md": "[ADR-001](../docs/adr/superseded/001-a.md)\n",
    })
    const r = run(root, "check")
    assert.deepEqual(r.out, [])
    assert.equal(r.code, 0)
    const lines = warned(r.err)
    assert.equal(lines.length, 3, r.err)
    assert.ok(lines.some((l) => l.includes("docs/adr/002-b.md:1: ADR_TITLE_JOINED 제목이 「잠그고,」")))
    assert.ok(lines.some((l) => l.includes("docs/adr/002-b.md:3: ADR_PARTIAL_STACK 부분 대체가 ADR-003, ADR-004 로 겹친다")))
    assert.ok(lines.some((l) => l.includes("docs/guide.md:1: ADR_SUPERSEDED_REF docs/adr/superseded/001-a.md 는 대체된 ADR-001 다. 지금 결정(ADR-003)")))
  })

  test("--changed-since 면 경고가 난 파일이나 관련 ADR 이 바뀐 것만 낸다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "처음"),
      "docs/adr/002-b.md": adr("ADR-002", "보드를 잠그고, 지문으로 거절한다"),
      "docs/guide.md": "[ADR-001](adr/001-a.md) 을 따른다.\n",
    })
    git(root, "checkout", "-qb", "feature")
    let r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(warned(r.err), [])

    write(root, {
      "docs/adr/001-a.md": adr("ADR-001", "처음", "- **대체된 부분**: 전체를 [ADR-003](003-c.md) 가 바꿨다.\n", "superseded"),
      "docs/adr/003-c.md": adr("ADR-003", "새 결정", "- **decision-type**: `architecture`\n- **대체**: [ADR-001](001-a.md)\n"),
    })
    r = run(root, "check", "--changed-since", "main", "--flat")
    const lines = warned(r.err)
    assert.equal(lines.length, 1, r.err)
    assert.ok(lines[0].includes("docs/guide.md:1: ADR_SUPERSEDED_REF docs/adr/001-a.md"))
  })
})

describe("ADR_POLICY_TYPE", () => {
  const warned = (err: string) => err.split("\n").filter((l) => l.includes("ADR_POLICY_TYPE"))
  const typed = (id: string, type: string, status = "accepted") => adr(id, "결정", `- **decision-type**: \`${type}\`\n`, status)

  test("새로 더한 현행 ADR 의 decision-type 이 domain-policy 면 경고하고 종료 코드는 0 이다", () => {
    const root = repo({ "docs/adr/001-a.md": typed("ADR-001", "architecture") })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/002-b.md": typed("ADR-002", "domain-policy") + REST })
    const r = run(root, "check", "--changed-since", "main")
    assert.equal(r.code, 0, r.out.join("\n"))
    const lines = warned(r.err)
    assert.equal(lines.length, 1, r.err)
    assert.ok(lines[0].startsWith("경고: docs/adr/002-b.md:4: ADR_POLICY_TYPE 새 ADR 의 decision-type 이 domain-policy 다"))
  })

  test("커밋한 새 ADR 도 기준에 없던 파일이라 경고한다", () => {
    const root = repo({ "docs/adr/001-a.md": typed("ADR-001", "architecture") })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/002-b.md": typed("ADR-002", "domain-policy") })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "add")
    assert.equal(warned(run(root, "check", "--changed-since", "main").err).length, 1)
  })

  test("커밋한 새 ADR 을 작업 트리에서 이름만 바꿔도 새 ADR 로 보고 경고한다", () => {
    const root = repo({ "docs/adr/001-a.md": typed("ADR-001", "architecture") })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/002-b.md": typed("ADR-002", "domain-policy") })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "add")
    git(root, "mv", "docs/adr/002-b.md", "docs/adr/002-renamed.md")
    const lines = warned(run(root, "check", "--changed-since", "main").err)
    assert.equal(lines.length, 1, lines.join("\n"))
    assert.ok(lines[0].includes("docs/adr/002-renamed.md:4: ADR_POLICY_TYPE"))
  })

  test("기준에 있던 domain-policy ADR 은 고치거나 이름을 바꿔도 경고하지 않는다", () => {
    const root = repo({ "docs/adr/001-a.md": typed("ADR-001", "domain-policy"), "docs/adr/002-b.md": typed("ADR-002", "domain-policy") })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/001-a.md": `${typed("ADR-001", "domain-policy")}- **맥락**: 고쳤다\n` })
    git(root, "mv", "docs/adr/002-b.md", "docs/adr/002-renamed.md")
    git(root, "commit", "-qam", "edit")
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(warned(r.err), [], r.err)
  })

  test("새 ADR 이라도 architecture, engineering-process 나 대체된 domain-policy 는 경고하지 않는다", () => {
    const root = repo({ "docs/adr/001-a.md": typed("ADR-001", "architecture") })
    git(root, "checkout", "-qb", "feature")
    write(root, {
      "docs/adr/002-b.md": typed("ADR-002", "architecture"),
      "docs/adr/003-c.md": typed("ADR-003", "engineering-process"),
      "docs/adr/superseded/004-d.md": typed("ADR-004", "domain-policy", "superseded"),
    })
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(warned(r.err), [], r.err)
  })

  test("--changed-since 없이 돌리면 새 ADR 을 알 수 없어 경고하지 않는다", () => {
    const root = repo({ "docs/adr/001-a.md": typed("ADR-001", "domain-policy") })
    assert.deepEqual(warned(run(root, "check").err), [])
  })
})

describe("--changed-since", () => {
  test("바뀐 파일의 위반만 종료 코드를 정하고 나머지는 PR 밖 위반 아래로 간다", () => {
    const root = repo({ "old.md": "[깨짐](none.md)\n", "docs/adr/001-a.md": adr("ADR-001", "가") })
    git(root, "checkout", "-qb", "feature")
    write(root, { "new.md": "[좋음](old.md)\n" })
    let r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["PR 밖 위반:", "old.md:1: BROKEN_LINK none.md"])
    assert.equal(r.code, 0)

    write(root, { "new.md": "[깨짐](gone.md)\n" })
    r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["new.md:1: BROKEN_LINK gone.md", "PR 밖 위반:", "old.md:1: BROKEN_LINK none.md"])
    assert.equal(r.code, 1)
  })

  test("ADR 이름을 바꾼 커밋 뒤 바뀌지 않은 문서의 깨진 링크는 바뀐 쪽이다", () => {
    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "guide.md": "[ADR-001](docs/adr/001-a.md)\n" })
    git(root, "checkout", "-qb", "feature")
    git(root, "mv", "docs/adr/001-a.md", "docs/adr/001-renamed.md")
    git(root, "commit", "-qm", "rename")
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["guide.md:1: BROKEN_LINK docs/adr/001-a.md"])
    assert.equal(r.code, 1)
  })

  test("ADR 을 더한 PR 이 색인을 고치지 않으면 걸린다", () => {
    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/adr/INDEX.md": "- [ADR-001](001-a.md)\n" })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/002-b.md": adr("ADR-002", "나") + REST })
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["docs/adr/INDEX.md:1: INDEX_DESYNC 색인에 없다: ADR-002"])
    assert.equal(r.code, 1)
  })

  test("stage 한 이름 바꾸기, 작업 트리 삭제, 대상 제목 변경은 바뀐 쪽이다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "gone.md": "# 가\n",
      "target.md": "# 옛 제목\n",
      "a.md": "[ADR-001](docs/adr/001-a.md)\n",
      "b.md": "[가](gone.md)\n",
      "c.md": "[가](target.md#옛-제목)\n",
    })
    git(root, "checkout", "-qb", "feature")
    git(root, "mv", "docs/adr/001-a.md", "docs/adr/001-b.md")
    rmSync(join(root, "gone.md"))
    write(root, { "target.md": "# 새 제목\n" })
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["a.md:1: BROKEN_LINK docs/adr/001-a.md", "b.md:1: BROKEN_LINK gone.md", "c.md:1: BROKEN_ANCHOR target.md#옛-제목"])
    assert.equal(r.code, 1)
  })

  test("바뀐 파일에 원래 있던 깨진 링크와 ADR 식별자는 PR 밖 위반이고 새로 적은 깨진 링크만 실패한다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "guide.md": "# 안내\n\n[옛 링크](none.md)\n[옛 앵커](#없는-제목)\nADR-001 을 따른다.\n",
    })
    git(root, "checkout", "-qb", "feature")
    write(root, { "guide.md": "# 안내\n\n한 줄을 더했다.\n\n[옛 링크](none.md)\n[옛 앵커](#없는-제목)\nADR-001 을 따른다.\n" })
    let r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["PR 밖 위반:", "guide.md:5: BROKEN_LINK none.md", "guide.md:6: BROKEN_ANCHOR #없는-제목", "guide.md:7: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-a.md"])
    assert.equal(r.code, 0)

    write(root, { "guide.md": "# 안내\n\n[새 링크](missing.md)\n\n[옛 링크](none.md)\n[옛 앵커](#없는-제목)\nADR-001 을 따른다.\n" })
    r = run(root, "check", "--changed-since", "main")
    assert.equal(r.out[0], "guide.md:3: BROKEN_LINK missing.md")
    assert.equal(r.out[1], "PR 밖 위반:")
    assert.equal(r.code, 1)
  })

  test("링크 대상을 지워 새로 깨진 링크는 그 문서를 함께 고쳤어도 새 위반이다", () => {
    const root = repo({ "target.md": "# 대상\n", "guide.md": "# 안내\n\n[대상](target.md)\n[옛 링크](none.md)\n" })
    git(root, "checkout", "-qb", "feature")
    rmSync(join(root, "target.md"))
    write(root, { "guide.md": "# 안내\n\n고친 줄.\n[대상](target.md)\n[옛 링크](none.md)\n" })
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["guide.md:4: BROKEN_LINK target.md", "PR 밖 위반:", "guide.md:5: BROKEN_LINK none.md"])
    assert.equal(r.code, 1)
  })

  test("ADR 이름을 바꿔 후보 경로가 달라져도 원래 있던 링크 없는 식별자는 PR 밖 위반이다", () => {
    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "guide.md": "ADR-001 을 따른다.\n" })
    git(root, "checkout", "-qb", "feature")
    git(root, "mv", "docs/adr/001-a.md", "docs/adr/001-renamed.md")
    write(root, { "guide.md": "# 안내\n\nADR-001 을 따른다.\n" })
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["PR 밖 위반:", "guide.md:3: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-renamed.md"])
    assert.equal(r.code, 0)
  })

  test("같은 날짜의 다른 날짜형 ADR 식별자로 바꿔 적으면 새 위반이다", () => {
    const root = repo({
      "docs/adr/ADR-20261007-alpha.md": "## ADR-20261007 / alpha: 가\n\n- **status**: `accepted`\n",
      "docs/adr/ADR-20261007-beta.md": "## ADR-20261007 / beta: 나\n\n- **status**: `accepted`\n",
      "guide.md": "ADR-20261007 / alpha 를 따른다.\n",
    })
    git(root, "checkout", "-qb", "feature")
    write(root, { "guide.md": "ADR-20261007 / beta 를 따른다.\n" })
    const r = run(root, "check", "--changed-since", "main")
    assert.match(r.out[0], /^guide\.md:1: ADR_UNLINKED ADR-20261007 \/ beta /)
    assert.equal(r.code, 1)
  })

  test("서브모듈을 빼서 새로 깨진 서브모듈 안 링크는 기준 쪽 임시 워크트리에서 깨져 보여도 새 위반이다", () => {
    // git 메모리 가짜는 서브모듈을 모른다. main 의 vendor 는 서브모듈이라 추적하지 않는 작업 파일로 두고,
    // 기준 커밋의 파일 목록(ls-tree -r -z)에 vendor 서브모듈 칸(160000)을 더해 실제 git 의 기준 트리 꼴을 만든다
    const root = repo({ "guide.md": "# 안내\n" })
    write(root, { "guide.md": "# 안내\n\n[대상](vendor/target.md)\n", "vendor/target.md": "# 대상\n" })
    git(root, "add", "guide.md")
    git(root, "commit", "-qm", "submodule")
    const withSubmodule: Command = (args, call) => {
      const done = memoryCommand(args, call)
      if (args[0] !== "ls-tree" || args[1] !== "-r" || args[2] !== "-z") return done
      return { ...done, stdout: `160000 commit ${"0".repeat(40)}\tvendor\0${String(done.stdout)}` }
    }
    assert.equal(run(root, "check").code, 0)
    git(root, "checkout", "-qb", "feature")
    rmSync(join(root, "vendor"), { recursive: true })
    write(root, { "guide.md": "# 안내\n\n고친 줄.\n[대상](vendor/target.md)\n" })
    const r = runWith({ git: withSubmodule }, root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["guide.md:4: BROKEN_LINK vendor/target.md"])
    assert.equal(r.code, 1)
  })

  test("원래 있던 깨진 링크를 한 번 더 적으면 늘어난 하나가 새 위반이다", () => {
    const root = repo({ "guide.md": "[옛 링크](none.md)\n" })
    git(root, "checkout", "-qb", "feature")
    write(root, { "guide.md": "[옛 링크](none.md)\n[또](none.md)\n" })
    const r = run(root, "check", "--changed-since", "main")
    assert.deepEqual(r.out, ["guide.md:2: BROKEN_LINK none.md", "PR 밖 위반:", "guide.md:1: BROKEN_LINK none.md"])
    assert.equal(r.code, 1)
  })

  test("기준 쪽 검사에 쓴 임시 워크트리를 남기지 않는다", () => {
    const root = repo({ "guide.md": "[옛 링크](none.md)\n" })
    git(root, "checkout", "-qb", "feature")
    write(root, { "guide.md": "# 고침\n[옛 링크](none.md)\n" })
    assert.equal(run(root, "check", "--changed-since", "main").code, 0)
    assert.equal(git(root, "worktree", "list").trim().split("\n").length, 1)
  })

  test("읽지 못하는 ref 는 2 다", () => {
    const root = repo({ "README.md": "# 가\n" })
    assert.equal(run(root, "check", "--changed-since", "no-such-ref").code, 2)
  })
})

describe("--scope 와 실패", () => {
  test("--scope 는 결과를 그 경로 아래로 좁힌다", () => {
    const root = repo({ "a/x.md": "[깨짐](none.md)\n", "b/y.md": "[깨짐](none.md)\n" })
    const r = run(root, "check", "--scope", "b")
    assert.deepEqual(r.out, ["b/y.md:1: BROKEN_LINK none.md"])
    assert.match(r.err, /검사한 Markdown: 1개/)
  })

  test("git 밖과 모르는 옵션은 2 다", () => {
    const outside = tempDir("adr-docs-nogit-")
    assert.equal(run(outside, "check").code, 2)
    const root = repo({ "README.md": "# 가\n" })
    assert.equal(run(root, "check", "--nope").code, 2)
    assert.equal(run(root, "lint").code, 2)
    assert.equal(run(root, "check", "--index", "table").code, 2)
  })
})

describe("머리말과 ADR 자기 번호", () => {
  test("닫힌 YAML 머리말과 자기 번호를 빼고 본문 줄 번호는 유지한다", () => {
    const root = repo({
      "docs/adr/028-example.md": adr("ADR-028", "응답", "ADR-028 의 결정이다. ADR-042 를 본다.\n"),
      "docs/adr/042-other.md": adr("ADR-042", "캐시"),
      "docs/pitfalls/example.md": "---\ntriggers: [ADR-042]\nsource: ADR-028\n---\nADR-042 를 본다.\n---\nADR-028 도 본다.\n",
    })
    const r = run(root, "check", "--scope", "docs")
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, [
      "docs/adr/028-example.md:4: ADR_UNLINKED ADR-042 → 후보: docs/adr/042-other.md",
      "docs/pitfalls/example.md:5: ADR_UNLINKED ADR-042 → 후보: docs/adr/042-other.md",
      "docs/pitfalls/example.md:7: ADR_UNLINKED ADR-028 → 후보: docs/adr/028-example.md",
    ])
  })

  test("닫히지 않은 머리말은 본문을 숨기지 않는다", () => {
    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가"), "docs/note.md": "---\nADR-001\n" })
    assert.deepEqual(run(root, "check").out, ["docs/note.md:2: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-a.md"])
  })

  test("ADR 밖의 같은 번호와 날짜 ADR 의 다른 문서는 계속 검사한다", () => {
    const root = repo({
      "docs/adr/ADR-20261007-alpha.md": adr("ADR-20261007 / alpha", "가", "ADR-20261007 / alpha 와 ADR-20261007 / beta\n"),
      "docs/adr/ADR-20261007-beta.md": adr("ADR-20261007 / beta", "나"),
      "docs/028-note.md": "ADR-20261007 / alpha\n",
    })
    const r = run(root, "check")
    assert.equal(r.code, 1)
    assert.equal(r.out.length, 2)
    assert.match(r.out[0], /docs\/028-note.md:1: ADR_UNLINKED/)
    assert.match(r.out[1], /ADR_UNLINKED ADR-20261007 \/ beta/)
  })
})

describe("supersede", () => {
  const overlay = (rows: string) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows}`
  const oldBody = `${adr("ADR-001", "가")}[가이드](../guide.md)\n![그림](../img/a.png)\n경로 docs/adr/001-a.md 는 문장이다.\n\n\`\`\`\n[예](001-a.md)\n\`\`\`\n`
  const files = () => ({
    "docs/adr/001-a.md": oldBody,
    "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
    "docs/guide.md": "# 가이드\n",
    "docs/img/a.png": "img\n",
    "modules/m/docs/adr/001-a.md": adr("ADR-001", "다른 폴더"),
    "README.md":
      "[옛](docs/adr/001-a.md#adr-001-가) [다른](modules/m/docs/adr/001-a.md)\n[밖](docs/adr/001-a.md) `[안](docs/adr/001-a.md)`\n\n경로 docs/adr/001-a.md 는 문장이다.\n\n[old]: docs/adr/001-a.md\n",
  })
  const args = ["supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--adr-dir", "docs/adr", "--adr-dir", "modules/m/docs/adr", "--index", "generated"]

  test("status 와 대체 표시를 바꾸고 보관 폴더로 옮긴 뒤 경로가 같은 링크만 고친다", () => {
    const root = repo(files())
    const done = run(root, ...args)
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.equal(
      readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"),
      [
        "## ADR-001: 가",
        "",
        "- **status**: `superseded`",
        "- **결정**: 본문",
        "[가이드](../../guide.md)",
        "![그림](../../img/a.png)",
        "경로 docs/adr/001-a.md 는 문장이다.",
        "- **대체된 부분**: [ADR-002](../002-b.md) 가 이 결정을 대체한다.",
        "",
        "```",
        "[예](001-a.md)",
        "```",
        "",
      ].join("\n"),
    )
    assert.equal(
      readFileSync(join(root, "README.md"), "utf8"),
      "[옛](docs/adr/superseded/001-a.md#adr-001-가) [다른](modules/m/docs/adr/001-a.md)\n[밖](docs/adr/superseded/001-a.md) `[안](docs/adr/001-a.md)`\n\n경로 docs/adr/001-a.md 는 문장이다.\n\n[old]: docs/adr/superseded/001-a.md\n",
    )
    assert.match(readFileSync(join(root, "docs/adr/002-b.md"), "utf8"), /\[ADR-001\]\(superseded\/001-a\.md\)/)
    assert.match(readFileSync(join(root, "docs/adr/INDEX.md"), "utf8"), /\[ADR-001\]\(superseded\/001-a\.md\)[\s\S]*\[ADR-002\]\(002-b\.md\)/)
    assert.equal(readFileSync(join(root, "modules/m/docs/adr/001-a.md"), "utf8"), adr("ADR-001", "다른 폴더"))
    assert.throws(() => readFileSync(join(root, "docs/adr/001-a.md"), "utf8"))
    assert.match(done.err, /ADR_SUPERSEDED_REF/)
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/001-a.md:3: SUPERSEDE_STATUS")))
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/001-a.md:1: ADR_MOVE docs/adr/superseded/001-a.md")))
    assert.ok(done.out.some((line) => line === "README.md:1: LINK_REWRITE docs/adr/superseded/001-a.md#adr-001-가"))
    assert.ok(done.out.every((line) => !line.includes("modules/m/docs/adr/001-a.md:")))
  })

  test("색인 생성을 켜지 않은 저장소는 사람이 쓴 INDEX.md 의 링크만 고치고 없는 색인을 만들지 않는다", () => {
    const root = repo({
      ...files(),
      "docs/adr/INDEX.md": "# 목록\n\n- [ADR-001](001-a.md) 사람이 쓴 설명\n- [ADR-002](002-b.md)\n",
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--adr-dir", "docs/adr", "--adr-dir", "modules/m/docs/adr")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.equal(readFileSync(join(root, "docs/adr/INDEX.md"), "utf8"), "# 목록\n\n- [ADR-001](superseded/001-a.md) 사람이 쓴 설명\n- [ADR-002](002-b.md)\n")
    assert.ok(done.out.every((line) => !line.includes("INDEX_WRITE")))
    assert.throws(() => readFileSync(join(root, "modules/m/docs/adr/INDEX.md"), "utf8"))
  })

  test("dry-run 은 바꿀 파일과 줄을 보이고 파일을 쓰지 않는다", () => {
    const root = repo(files())
    const done = run(root, ...args, "--dry-run")
    assert.equal(done.code, 0, done.err)
    assert.match(done.err, /dry-run: 파일을 쓰지 않았다/)
    assert.doesNotMatch(done.err, /검사한 Markdown/)
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/001-a.md:5: LINK_REWRITE ../../guide.md")))
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/001-a.md:8: SUPERSEDE_MARKER")))
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/INDEX.md:1: INDEX_WRITE")))
    assert.equal(readFileSync(join(root, "docs/adr/001-a.md"), "utf8"), oldBody)
    assert.equal(git(root, "status", "--porcelain"), "")
  })

  test("오버레이 보관 폴더로 옮기고, 폴더 없음이면 옮기지 않는다", () => {
    const archived = repo({
      ...files(),
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `modules/m/docs/adr` |\n| ADR 대체 배치 | `archive/` 폴더 |\n| ADR 색인 생성 | 한다 |\n"),
    })
    const moved = run(archived, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(moved.code, 0, `${moved.out.join("\n")}\n${moved.err}`)
    assert.match(readFileSync(join(archived, "docs/adr/archive/001-a.md"), "utf8"), /\[ADR-002\]\(\.\.\/002-b\.md\)/)
    assert.match(readFileSync(join(archived, "docs/adr/INDEX.md"), "utf8"), /\[ADR-001\]\(archive\/001-a\.md\)/)
    assert.equal(run(archived, "check").code, 0)

    const flat = repo({
      ...files(),
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `modules/m/docs/adr` |\n| ADR 대체 배치 | 폴더 없음 |\n"),
    })
    const stayed = run(flat, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(stayed.code, 0, `${stayed.out.join("\n")}\n${stayed.err}`)
    assert.ok(stayed.out.every((line) => !line.includes("ADR_MOVE")))
    assert.match(readFileSync(join(flat, "docs/adr/001-a.md"), "utf8"), /- \*\*status\*\*: `superseded`[\s\S]*\[ADR-002\]\(002-b\.md\)/)
    assert.throws(() => readFileSync(join(flat, "docs/adr/superseded/001-a.md"), "utf8"))
  })

  test("이미 있는 대체된 부분 문장은 남기고 새 ADR 링크를 더한다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가", "- **대체된 부분**: [ADR-003](003-c.md) 이 일부를 바꿨다.\n"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
      "docs/adr/003-c.md": adr("ADR-003", "일부", "- **대체**: [ADR-001](001-a.md)\n"),
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    const text = readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8")
    assert.match(text, /\[ADR-003\]\(\.\.\/003-c\.md\) 이 일부를 바꿨다\./)
    assert.match(text, /- \*\*결정\*\*: 본문\n- \*\*대체된 부분\*\*: \[ADR-002\]\(\.\.\/002-b\.md\) 가 이 결정을 대체한다\./)
  })

  test("결정이 여러 줄이면 이어지는 문장 뒤에 대체 표시를 넣어 결정의 참고 링크를 대체 관계로 읽지 않는다", () => {
    const root = repo({
      "docs/adr/001-a.md": "## ADR-001: 가\n\n- **status**: `accepted`\n- **결정**: 본문\n  [ADR-003](003-c.md) 의 방법을 쓴다.\n  - 하위 항목\n- **이유**: 까닭\n",
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
      "docs/adr/003-c.md": adr("ADR-003", "참고"),
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--index", "generated")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.equal(
      readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"),
      "## ADR-001: 가\n\n- **status**: `superseded`\n- **결정**: 본문\n  [ADR-003](../003-c.md) 의 방법을 쓴다.\n  - 하위 항목\n- **대체된 부분**: [ADR-002](../002-b.md) 가 이 결정을 대체한다.\n- **이유**: 까닭\n",
    )
  })

  test("결정 항목 안의 코드 블록에 제목이 있어도 닫는 펜스 뒤에 대체 표시를 넣는다", () => {
    const root = repo({
      "docs/adr/001-a.md": "## ADR-001: 가\n\n- **status**: `accepted`\n- **결정**: 본문\n  ```md\n  # Example\n\n  - 예시 항목\n  ```\n- **이유**: 까닭\n",
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--index", "generated")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.equal(
      readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"),
      "## ADR-001: 가\n\n- **status**: `superseded`\n- **결정**: 본문\n  ```md\n  # Example\n\n  - 예시 항목\n  ```\n- **대체된 부분**: [ADR-002](../002-b.md) 가 이 결정을 대체한다.\n- **이유**: 까닭\n",
    )
    assert.match(readFileSync(join(root, "docs/adr/INDEX.md"), "utf8"), /\[ADR-001\]\(superseded\/001-a\.md\).*ADR-002/)
  })

  test("옮긴 파일의 링크가 새 위치의 현재 폴더면 점 경로로, 파일 이름의 #과 %는 인코딩해 고친다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가", "[보관 목록](superseded/) [가이드](../C%23.md) [비율](../50%25.md#adr-x)\n"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
      "docs/adr/superseded/README.md": "# 보관\n",
      "docs/C#.md": "# 가이드\n",
      "docs/50%.md": "# ADR X\n",
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.match(readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"), /\[보관 목록\]\(\.\/\) \[가이드\]\(\.\.\/\.\.\/C%23\.md\) \[비율\]\(\.\.\/\.\.\/50%25\.md#adr-x\)/)
  })

  test("기존 대체된 부분 링크의 글에 ADR 식별자가 없으면 색인이 읽는 대체 표시를 더 넣는다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가", "- **대체된 부분**: [새 결정](002-b.md) 이 바꿨다.\n"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--index", "generated")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.match(readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"), /\[ADR-002\]\(\.\.\/002-b\.md\) 가 이 결정을 대체한다\./)
    assert.match(readFileSync(join(root, "docs/adr/INDEX.md"), "utf8"), /\[ADR-001\]\(superseded\/001-a\.md\).*ADR-002/)
  })

  test("이미지를 감싼 링크는 바깥 링크 대상도 옮긴 경로로 고친다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
      "badge.png": "img\n",
      "README.md": "[![결정 보기](badge.png)](docs/adr/001-a.md) [![가](docs/adr/001-a.md)](badge.png)\n",
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.equal(readFileSync(join(root, "README.md"), "utf8"), "[![결정 보기](badge.png)](docs/adr/superseded/001-a.md) [![가](docs/adr/superseded/001-a.md)](badge.png)\n")
  })

  test("이미 보관 폴더에 있으면 한 번 더 옮기지 않고, 다시 실행해도 파일을 더 고치지 않는다", () => {
    const root = repo({
      "docs/adr/superseded/001-a.md": adr("ADR-001", "가"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](superseded/001-a.md)\n"),
    })
    const first = run(root, "supersede", "docs/adr/superseded/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(first.code, 0, `${first.out.join("\n")}\n${first.err}`)
    assert.ok(first.out.every((line) => !line.includes("ADR_MOVE")))
    assert.match(readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"), /\[ADR-002\]\(\.\.\/002-b\.md\)/)
    const again = run(root, "supersede", "docs/adr/superseded/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(again.code, 0, again.err)
    assert.deepEqual(again.out, [])
  })

  test("새 ADR 이 옛 파일을 링크하지 않으면 check 가 실패하고 이동은 남는다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정"),
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(done.code, 1)
    assert.ok(done.out.some((line) => line.includes("ADR_BACKLINK")))
    assert.match(readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"), /status\*\*: `superseded`/)
  })

  test("경로가 ADR 이 아니거나 보관 경로에 파일이 있으면 종료 코드 2 다", () => {
    const root = repo({
      "README.md": "# 가\n",
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정"),
      "docs/adr/superseded/001-a.md": adr("ADR-001", "이미 있음"),
    })
    assert.equal(run(root, "supersede").code, 2)
    assert.equal(run(root, "supersede", "docs/adr/001-a.md").code, 2)
    assert.equal(run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/001-a.md").code, 2)
    const missing = run(root, "supersede", "README.md", "--by", "docs/adr/002-b.md")
    assert.equal(missing.code, 2)
    assert.match(missing.err, /ADR 파일이 아니다/)
    const clash = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(clash.code, 2)
    assert.match(clash.err, /보관 경로에 이미 파일이 있다/)
    assert.match(readFileSync(join(root, "docs/adr/001-a.md"), "utf8"), /`accepted`/)
  })
})

describe("지운다", () => {
  const overlay = (rows: string) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows}`
  const pair = {
    "docs/adr/001-a.md": adr("ADR-001", "가"),
    "docs/adr/002-b.md": adr("ADR-002", "새 결정"),
  }

  test("배치가 지운다면 옛 ADR 을 옮기지 않고 지우고, 생성을 켠 색인에서는 그 행을 빼 다시 쓴다", () => {
    const root = repo({
      ...pair,
      ".claude/plan-overlay.md": overlay("| ADR 대체 배치 | 지운다 |\n| ADR 색인 생성 | 한다 |\n"),
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md")
    assert.equal(done.code, 0, `${done.out.join("\n")}\n${done.err}`)
    assert.throws(() => readFileSync(join(root, "docs/adr/001-a.md"), "utf8"))
    assert.throws(() => readFileSync(join(root, "docs/adr/superseded/001-a.md"), "utf8"))
    assert.equal(readFileSync(join(root, "docs/adr/002-b.md"), "utf8"), pair["docs/adr/002-b.md"])
    const index = readFileSync(join(root, "docs/adr/INDEX.md"), "utf8")
    assert.match(index, /\[ADR-002\]\(002-b\.md\)/)
    assert.doesNotMatch(index, /ADR-001/)
    assert.ok(done.out.includes("docs/adr/001-a.md:1: ADR_DELETE 파일을 지운다"))
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/INDEX.md:1: INDEX_WRITE")))
  })

  test("남은 Markdown 링크는 고치지 않고 경로와 줄로 보인다", () => {
    const readme = "[옛](docs/adr/001-a.md#adr-001-가)\n`[안](docs/adr/001-a.md)`\n\n[old]: docs/adr/001-a.md\n[![보기](badge.png)](docs/adr/001-a.md)\n"
    const next = adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n")
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/002-b.md": next,
      "README.md": readme,
      "badge.png": "img\n",
    })
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--delete")
    assert.equal(done.code, 1, `${done.out.join("\n")}\n${done.err}`)
    const left = done.out.filter((line) => line.includes("LINK_LEFT") || line.includes("ADR_DELETE"))
    assert.deepEqual(left, [
      "README.md:1: LINK_LEFT docs/adr/001-a.md#adr-001-가",
      "README.md:4: LINK_LEFT docs/adr/001-a.md",
      "README.md:5: LINK_LEFT docs/adr/001-a.md",
      "docs/adr/001-a.md:1: ADR_DELETE 파일을 지운다",
      "docs/adr/002-b.md:4: LINK_LEFT 001-a.md",
    ])
    assert.ok(done.out.some((line) => line.includes("BROKEN_LINK")))
    assert.ok(done.out.every((line) => !line.includes("LINK_REWRITE") && !line.includes("ADR_MOVE")))
    assert.equal(readFileSync(join(root, "README.md"), "utf8"), readme)
    assert.equal(readFileSync(join(root, "docs/adr/002-b.md"), "utf8"), next)
    assert.throws(() => readFileSync(join(root, "docs/adr/001-a.md"), "utf8"))
  })

  test("dry-run 은 지울 파일과 고칠 링크만 보이고 파일을 바꾸지 않는다", () => {
    const root = repo({ ...pair, "README.md": "[옛](docs/adr/001-a.md)\n" })
    const before = readFileSync(join(root, "docs/adr/001-a.md"), "utf8")
    const done = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--delete", "--dry-run", "--index", "generated")
    assert.equal(done.code, 0, done.err)
    assert.match(done.err, /dry-run: 파일을 쓰지 않았다/)
    assert.doesNotMatch(done.err, /검사한 Markdown/)
    assert.ok(done.out.includes("docs/adr/001-a.md:1: ADR_DELETE 파일을 지운다"))
    assert.ok(done.out.includes("README.md:1: LINK_LEFT docs/adr/001-a.md"))
    assert.ok(done.out.some((line) => line.startsWith("docs/adr/INDEX.md:1: INDEX_WRITE")))
    assert.equal(readFileSync(join(root, "docs/adr/001-a.md"), "utf8"), before)
    assert.equal(readFileSync(join(root, "README.md"), "utf8"), "[옛](docs/adr/001-a.md)\n")
    assert.equal(git(root, "status", "--porcelain"), "")
  })

  test("커밋하지 않은 변경이 있거나 커밋에 없으면 지우지 않는다", () => {
    const root = repo(pair)
    const changed = `${pair["docs/adr/001-a.md"]}고친 문장\n`
    writeFileSync(join(root, "docs/adr/001-a.md"), changed)
    const dirty = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--delete")
    assert.equal(dirty.code, 2, dirty.err)
    assert.match(dirty.err, /커밋하지 않은 변경이 있어 지우지 않는다/)
    assert.equal(readFileSync(join(root, "docs/adr/001-a.md"), "utf8"), changed)

    const fresh = repo({ "docs/adr/002-b.md": adr("ADR-002", "새 결정") })
    write(fresh, { "docs/adr/001-a.md": adr("ADR-001", "가") })
    const untracked = run(fresh, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--delete")
    assert.equal(untracked.code, 2, untracked.err)
    assert.match(untracked.err, /커밋하지 않은 변경이 있어 지우지 않는다/)
    assert.match(readFileSync(join(fresh, "docs/adr/001-a.md"), "utf8"), /ADR-001/)
  })

  test("superseded 나 retired, 남은 보관 폴더는 위반이고 일부만 대체된 accepted 는 통과한다", () => {
    const kept = {
      "docs/adr/001-a.md": adr("ADR-001", "일부", "- **대체된 부분**: [ADR-002](002-b.md) 가 한 줄을 바꿨다.\n"),
      "docs/adr/002-b.md": adr("ADR-002", "새 결정", "- **대체**: [ADR-001](001-a.md)\n"),
    }
    const root = repo({
      ...kept,
      "docs/adr/003-c.md": adr("ADR-003", "버린 결정", "", "superseded"),
      "docs/adr/004-d.md": adr("ADR-004", "은퇴", "", "retired"),
      "docs/adr/superseded/README.md": "# 보관\n",
    })
    const found = run(root, "check", "--delete")
    assert.equal(found.code, 1)
    assert.deepEqual(found.out, [
      "docs/adr/003-c.md:3: ADR_PLACEMENT 지우는 저장소에는 status 가 superseded 인 ADR 을 두지 않는다",
      "docs/adr/004-d.md:3: ADR_PLACEMENT 지우는 저장소에는 status 가 retired 인 ADR 을 두지 않는다",
      "docs/adr/superseded:1: ADR_PLACEMENT 지우는 저장소에는 보관 폴더 superseded/ 를 두지 않는다",
    ])
    const byOverlay = repo({ ...kept, ".claude/plan-overlay.md": overlay("| ADR 대체 배치 | 지운다 |\n") })
    assert.equal(run(byOverlay, "check").code, 0, run(byOverlay, "check").out.join("\n"))
  })

  test("이번 PR 이 보관 폴더 안을 만들면 위반이고, 그 안의 ADR 도 위반이다", () => {
    const root = repo({
      "docs/adr/001-a.md": adr("ADR-001", "가"),
      "docs/adr/INDEX.md": "- [ADR-001](001-a.md)\n- [ADR-010](superseded/010-kept.md)\n",
    })
    git(root, "checkout", "-qb", "feature")
    write(root, {
      "docs/adr/superseded/README.md": "# 보관\n",
      "docs/adr/superseded/010-kept.md": adr("ADR-010", "남긴 결정", REST),
    })
    const found = run(root, "check", "--delete", "--changed-since", "main")
    assert.equal(found.code, 1, found.out.join("\n"))
    assert.deepEqual(found.out, [
      "docs/adr/superseded:1: ADR_PLACEMENT 지우는 저장소에는 보관 폴더 superseded/ 를 두지 않는다",
      "docs/adr/superseded/010-kept.md:3: ADR_PLACEMENT 지우는 저장소의 보관 폴더에 ADR 을 두지 않는다",
    ])
  })

  test("--delete 는 --flat 이나 --archive-dir-name 과 함께 쓸 수 없다", () => {
    const root = repo(pair)
    const before = readFileSync(join(root, "docs/adr/001-a.md"), "utf8")
    for (const extra of [["--flat"], ["--archive-dir-name", "archive"]]) {
      const refused = run(root, "supersede", "docs/adr/001-a.md", "--by", "docs/adr/002-b.md", "--delete", ...extra)
      assert.equal(refused.code, 2, extra.join(" "))
      assert.match(refused.err, /함께 쓸 수 없다/)
    }
    assert.equal(readFileSync(join(root, "docs/adr/001-a.md"), "utf8"), before)
    assert.equal(run(root, "check", "--delete", "--flat").code, 2)
  })
})

describe("ADR 폴더 주제", () => {
  const overlay = (rows: string) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows}`
  const dirs = "| ADR 폴더 | `docs/adr` `connectors/docs/adr` `modules/board/docs/adr` |\n"
  const topics = `${dirs}| ADR 폴더 주제 | 이름 \`connector-\` \`connectors/docs/adr\` 이름 \`con-\` \`docs/adr\` 영역 \`board\` \`modules/board/docs/adr\` 영역 \`merge\` \`docs/adr\` |\n`
  const folders = (errOrOut: string[]) => errOrOut.filter((line) => line.includes("ADR_FOLDER"))

  test("주제를 적지 않으면 이름과 폴더를 가리지 않는다", () => {
    const root = repo({ "docs/adr/001-connector-retry.md": adr("ADR-001", "재시도") })
    const r = run(root, "check")
    assert.equal(r.code, 0, r.out.join("\n"))
    assert.deepEqual(folders(r.out), [])
  })

  test("이름 앞부분이 가리키는 폴더에 있으면 통과하고, 다른 폴더에 있으면 있어야 할 폴더를 보인다", () => {
    const right = repo({
      ".claude/plan-overlay.md": overlay(topics),
      "connectors/docs/adr/001-connector-retry.md": adr("ADR-001", "재시도"),
      "docs/adr/002-con-other.md": adr("ADR-002", "다른 이름"),
    })
    assert.equal(run(right, "check").code, 0)

    const wrong = repo({
      ".claude/plan-overlay.md": overlay(topics),
      "docs/adr/001-connector-retry.md": adr("ADR-001", "재시도"),
    })
    const r = run(wrong, "check")
    assert.equal(r.code, 1)
    assert.deepEqual(folders(r.out), ["docs/adr/001-connector-retry.md:1: ADR_FOLDER 이름 connector- 에 해당하는 ADR 은 connectors/docs/adr 에 둔다"])
  })

  test("어느 규칙에도 없는 이름은 폴더를 보지 않고, 날짜 꼴도 번호 뒤 이름으로 본다", () => {
    const named = repo({
      ".claude/plan-overlay.md": overlay(topics),
      "docs/adr/001-auth.md": adr("ADR-001", "인증"),
      "modules/board/docs/adr/002-boarding.md": adr("ADR-002", "탑승", "- **영역**: `boarding`\n"),
    })
    assert.equal(run(named, "check").code, 0, run(named, "check").out.join("\n"))

    const dated = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `connectors/docs/adr` |\n| ADR 폴더 주제 | 이름 `connector-` `connectors/docs/adr` |\n"),
      "docs/adr/ADR-20260101-connector-retry.md": "## ADR-20260101 / connector-retry: 재시도\n\n- **status**: `accepted`\n",
    })
    const r = run(dated, "check")
    assert.equal(r.code, 1)
    assert.match(r.out.join("\n"), /connectors\/docs\/adr/)
  })

  test("이름과 영역이 서로 다른 폴더를 가리키면 둘 다 알린다", () => {
    const root = repo({
      ".claude/plan-overlay.md": overlay(topics),
      "connectors/docs/adr/001-connector-retry.md": adr("ADR-001", "재시도", "- **영역**: `board`\n"),
    })
    const r = run(root, "check")
    assert.equal(r.code, 1)
    assert.match(r.out[0], /^connectors\/docs\/adr\/001-connector-retry\.md:4: ADR_FOLDER /)
    assert.match(r.out[0], /connectors\/docs\/adr/)
    assert.match(r.out[0], /modules\/board\/docs\/adr/)
  })

  test("영역만 맞으면 그 폴더를 요구하고, 기준에 있던 위반은 PR 밖이다", () => {
    const wrong = repo({
      ".claude/plan-overlay.md": overlay(topics),
      "docs/adr/001-auth.md": adr("ADR-001", "인증", "- **영역**: `board`\n"),
    })
    const placed = run(wrong, "check")
    assert.match(placed.out[0], /modules\/board\/docs\/adr 에 둔다/)

    const root = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `connectors/docs/adr` |\n| ADR 폴더 주제 | 이름 `connector-` `connectors/docs/adr` |\n"),
      "docs/adr/001-connector-retry.md": adr("ADR-001", "재시도"),
      "README.md": "# 가\n",
    })
    git(root, "checkout", "-qb", "feature")
    write(root, { "README.md": "# 나\n" })
    const r = run(root, "check", "--changed-since", "main")
    assert.equal(r.code, 0, r.out.join("\n"))
    assert.equal(r.out[0], "PR 밖 위반:")
    assert.match(r.out[1], /ADR_FOLDER/)
  })

  test("주제 폴더가 ADR 폴더 glob 과 맞지 않으면 종료 코드 2 고, 한 층을 푼 폴더는 아직 없어도 된다", () => {
    const missing = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `modules/*/docs/adr` |\n| ADR 폴더 주제 | 이름 `connector-` `connectors/docs/adr` |\n"),
      "docs/adr/001-a.md": adr("ADR-001", "가"),
    })
    const missed = run(missing, "check")
    assert.equal(missed.code, 2)
    assert.match(missed.err, /connectors\/docs\/adr/)

    const deeper = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `modules/*/docs/adr` |\n| ADR 폴더 주제 | 영역 `board` `modules/board/extra/docs/adr` |\n"),
      "docs/adr/001-a.md": adr("ADR-001", "가"),
    })
    assert.equal(run(deeper, "check").code, 2)

    const matched = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` `modules/*/docs/adr` |\n| ADR 폴더 주제 | 영역 `board` `modules/board/docs/adr` |\n"),
      "docs/adr/001-auth.md": adr("ADR-001", "인증"),
    })
    assert.equal(run(matched, "check").code, 0)

    const hidden = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `modules/*/docs/adr` |\n| ADR 폴더 주제 | 영역 `board` `modules/.board/docs/adr` |\n"),
      "docs/adr/001-a.md": adr("ADR-001", "가"),
    })
    const hiddenRun = run(hidden, "check")
    assert.equal(hiddenRun.code, 2)
    assert.match(hiddenRun.err, /modules\/\.board\/docs\/adr/)

    const literalHidden = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `modules/.board/docs/adr` |\n| ADR 폴더 주제 | 영역 `board` `modules/.board/docs/adr` |\n"),
      "docs/adr/001-a.md": adr("ADR-001", "가"),
    })
    const literal = run(literalHidden, "check")
    assert.notEqual(literal.code, 2)
    assert.doesNotMatch(literal.err, /맞지 않는다/)

    assert.equal(run(missing, "check", "--adr-dir", "docs/adr").code, 2)

    const scoped = repo({
      ".claude/plan-overlay.md": overlay("| ADR 폴더 | `docs/adr` |\n| ADR 폴더 주제 | 이름 `connector-` `docs/adr` |\n"),
      "docs/adr/001-connector-retry.md": adr("ADR-001", "재시도"),
    })
    assert.equal(run(scoped, "check").code, 0)
    const other = run(scoped, "check", "--adr-dir", "other/adr")
    assert.notEqual(other.code, 2, other.err)
    assert.doesNotMatch(other.err, /맞지 않는다/)
    assert.deepEqual(folders(other.out), [])
  })

  test("ADR 폴더 주제 형식이 틀리면 종료 코드 2 다", () => {
    for (const cell of [
      "`connector-` `connectors/docs/adr`",
      "이름 connector- `connectors/docs/adr`",
      "종류 `connector-` `connectors/docs/adr`",
      "이름 `connector-` `../secret`",
      "이름 `connector-` `/tmp/adr`",
      "이름 `connector-` `connectors/*/docs/adr`",
      "이름 `connector-` `connectors/docs/adr` 그리고",
      "이름 `con nector` `connectors/docs/adr`",
      "이름 `connector-` `connectors/docs/adr` 이름 `connector-` `docs/adr`",
    ]) {
      const root = repo({
        ".claude/plan-overlay.md": overlay(`| ADR 폴더 주제 | ${cell} |\n`),
        "docs/adr/001-a.md": adr("ADR-001", "가"),
      })
      const r = run(root, "check")
      assert.equal(r.code, 2, cell)
      assert.match(r.err, /ADR 폴더 주제/, cell)
    }
  })
})

describe("ADR 개정 방식과 ADR 작성 안내", () => {
  const overlay = (rows: string) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows}`
  const IN_PLACE = overlay("| ADR 개정 방식 | 본문을 고친다 |\n")
  const revised = `${adr("ADR-001", "가")}- **개정 2026-11-17(사용자 결정)**: 기본값을 바꾼다\n`

  test("값이 없으면 개정 줄을 보지 않고, 본문을 고친다 면 위반이다", () => {
    assert.deepEqual(run(repo({ "docs/adr/001-a.md": revised }), "check").out, [])
    const r = run(repo({ ".claude/plan-overlay.md": IN_PLACE, "docs/adr/001-a.md": revised }), "check")
    assert.equal(r.code, 1)
    assert.deepEqual(r.out, ["docs/adr/001-a.md:5: ADR_REVISION 개정 이력 줄이 있다. 본문을 지금 결정으로 고치고 이 줄을 지운다: - **개정 2026-11-17(사용자 결정)**: 기본값을 바꾼다"])
  })

  test("글자로 확실한 꼴만 개정 줄이다", () => {
    for (const line of ["- **개정**: 글", "- **개정 이력**:", "* **개정:** 글", "- **개정(2026-01-02)**: 글", "  - **2026-01-02 개정**: 글", "## 개정 이력", "### 개정 2026-01-02"])
      assert.ok(isRevisionLine(line), line)
    for (const line of ["- **개정 방식**: 글", "- **결정**: 개정 이력을 두지 않는다", "개정: 글", "- **대체된 부분**: 글", "## 개정 이력을 두지 않는 이유", "- **재개정**: 글"])
      assert.ok(!isRevisionLine(line), line)
  })

  test("코드 블록 안과 보관한 ADR 은 보지 않고, 기준에 있던 개정 줄은 PR 밖이다", () => {
    const root = repo({
      ".claude/plan-overlay.md": IN_PLACE,
      "docs/adr/001-a.md": revised,
      "docs/adr/002-b.md": `${adr("ADR-002", "나")}\n\`\`\`md\n- **개정**: 예시\n\`\`\`\n`,
      "docs/adr/superseded/003-c.md": `${adr("ADR-003", "다", "", "superseded")}- **개정**: 옛 줄\n`,
    })
    assert.equal(run(root, "check").out.length, 1)
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/001-a.md": `${revised}\n글\n` })
    const kept = run(root, "check", "--changed-since", "main")
    assert.equal(kept.code, 0, kept.out.join("\n"))
    assert.equal(kept.out[0], "PR 밖 위반:")
    write(root, { "docs/adr/001-a.md": `${revised}- **개정 2026-12-01**: 더한 줄\n` })
    const added = run(root, "check", "--changed-since", "main")
    assert.equal(added.code, 1)
    assert.match(added.out[0], /^docs\/adr\/001-a\.md:6: ADR_REVISION .*더한 줄$/)
  })

  test("정한 글이 아니면 종료 코드 2 이고, 작성 안내를 켜도 검사 결과는 같다", () => {
    for (const row of ["ADR 개정 방식 | 이력을 쌓는다", "ADR 작성 안내 | 켠다"]) {
      const r = run(repo({ ".claude/plan-overlay.md": overlay(`| ${row} |\n`), "docs/adr/001-a.md": adr("ADR-001", "가") }), "check")
      assert.equal(r.code, 2, row)
      assert.ok(r.err.includes(row.split(" | ")[0]), r.err)
    }
    for (const value of ["한다", "`한다`", "하지 않는다", ""]) {
      const r = run(repo({ ".claude/plan-overlay.md": overlay(`| ADR 작성 안내 | ${value} |\n`), "docs/adr/001-a.md": revised }), "check")
      assert.deepEqual([r.code, r.out], [0, []], value)
    }
  })
})

describe("새 ADR 의 decision-type 과 남길 조건", () => {
  const notes = (err: string, code: string) => err.split("\n").filter((line) => line.includes(code))
  const typed = (title: string, decision = "큐를 고른다") => `# ADR-002: ${title}\n\n- **status**: \`accepted\`\n- **decision-type**: \`architecture\`\n- **결정**: ${decision}\n${REST}`

  function added(text: string) {
    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가", "- **decision-type**: `architecture`\n") + REST })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/002-b.md": text })
    return run(root, "check", "--changed-since", "main")
  }

  test("decision-type 이 없는 새 ADR 은 경고하고, 있는 ADR 과 기준에 있던 ADR 은 경고하지 않는다", () => {
    const missing = added(adr("ADR-002", "큐를 고른다") + REST)
    assert.equal(missing.code, 0, missing.out.join("\n"))
    assert.equal(notes(missing.err, "ADR_TYPE_MISSING").length, 1, missing.err)
    assert.match(notes(missing.err, "ADR_TYPE_MISSING")[0], /decision-type 이 없다/)

    const present = added(typed("큐를 고른다"))
    assert.deepEqual(notes(present.err, "ADR_TYPE_MISSING"), [], present.err)
    assert.deepEqual(notes(present.err, "ADR_NOT_RECORD"), [], present.err)

    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "가") + REST })
    git(root, "checkout", "-qb", "feature")
    write(root, { "docs/adr/001-a.md": adr("ADR-001", "가") + REST + "고친 문장.\n" })
    const edited = run(root, "check", "--changed-since", "main")
    assert.deepEqual(notes(edited.err, "ADR_TYPE_MISSING"), [], edited.err)
  })

  test("동작 규칙이나 상태를 저장하는 단위는 경고하고, 동작 방식과 상태 저장은 경고하지 않는다", () => {
    for (const title of ["코드의 동작 규칙을 정한다", "상태를 저장하는 단위를 정한다"]) {
      const hit = added(typed(title))
      assert.equal(hit.code, 0, hit.out.join("\n"))
      const lines = notes(hit.err, "ADR_NOT_RECORD")
      assert.equal(lines.length, 1, title + hit.err)
      assert.match(lines[0], /기능 문서의 결정 표/)
    }
    for (const title of ["동작 방식을 고른다", "상태를 파일에 저장한다"]) {
      const miss = added(typed(title))
      assert.deepEqual(notes(miss.err, "ADR_NOT_RECORD"), [], title + miss.err)
    }
  })

  test("파일이나 폴더 하나의 자리와 등록은 경고하고, 잠금이나 플러그인 자리는 경고하지 않는다", () => {
    for (const title of ["로그 폴더 하나의 자리를 정한다", "설정 파일 하나를 등록한다"]) {
      const hit = added(typed(title))
      const lines = notes(hit.err, "ADR_NOT_RECORD")
      assert.equal(lines.length, 1, title + hit.err)
      assert.match(lines[0], /구조 문서나 기여 안내/)
    }
    for (const title of ["파일을 잠금으로 지킨다", "폴더를 플러그인 안에 둔다"]) {
      const miss = added(typed(title))
      assert.deepEqual(notes(miss.err, "ADR_NOT_RECORD"), [], title + miss.err)
    }
  })

  test("제품, 화면, 운영 정책은 경고하고, 운영 비용과 화면 확인은 경고하지 않는다", () => {
    for (const title of ["예약의 운영 정책을 정한다", "로그인 화면 정책을 정한다"]) {
      const hit = added(typed(title))
      const lines = notes(hit.err, "ADR_NOT_RECORD")
      assert.equal(lines.length, 1, title + hit.err)
      assert.match(lines[0], /spec 결정 표/)
    }
    for (const title of ["운영 비용 때문에 Redis 를 고른다", "완료 전에 화면을 확인한다"]) {
      const miss = added(typed(title))
      assert.deepEqual(notes(miss.err, "ADR_NOT_RECORD"), [], title + miss.err)
    }
  })

  test("단순한 개발 절차 규칙은 경고하고, 도구를 고른 개발 절차는 경고하지 않는다", () => {
    const hit = added(typed("커밋 전 확인이라는 단순한 개발 절차 규칙을 적는다"))
    assert.equal(notes(hit.err, "ADR_NOT_RECORD").length, 1, hit.err)
    assert.match(notes(hit.err, "ADR_NOT_RECORD")[0], /절차 문서/)
    const miss = added(typed("개발 절차를 도구로 고른다"))
    assert.deepEqual(notes(miss.err, "ADR_NOT_RECORD"), [], miss.err)
  })

  test("문서를 쓰는 규칙과 남길 기준은 경고하고, 검사 단계와 링크는 경고하지 않는다", () => {
    for (const title of ["문서를 쓰는 규칙을 정한다", "ADR 에 무엇을 남길지를 정한다"]) {
      const hit = added(typed(title))
      const lines = notes(hit.err, "ADR_NOT_RECORD")
      assert.equal(lines.length, 1, title + hit.err)
      assert.match(lines[0], /규칙을 가진 문서/)
    }
    for (const title of ["문서를 쓰는 단계에서 검사한다", "ADR 에 링크를 건다"]) {
      const miss = added(typed(title))
      assert.deepEqual(notes(miss.err, "ADR_NOT_RECORD"), [], title + miss.err)
    }
  })

  test("결정 줄의 문구는 경고하고, 본문에만 있거나 대체된 ADR 이거나 기준 없이 돌리면 경고하지 않는다", () => {
    const onDecision = added(typed("큐를 고른다", "로그 폴더 하나의 자리를 정한다"))
    assert.equal(onDecision.code, 0, onDecision.out.join("\n"))
    const lines = notes(onDecision.err, "ADR_NOT_RECORD")
    assert.equal(lines.length, 1, onDecision.err)
    assert.match(lines[0], /docs\/adr\/002-b\.md:5: ADR_NOT_RECORD/)

    const inBody = added(`${typed("큐를 고른다")}\n로그 폴더 하나의 자리를 본문에서만 말한다.\n`)
    assert.deepEqual(notes(inBody.err, "ADR_NOT_RECORD"), [], inBody.err)

    const archived = added(adr("ADR-002", "로그 폴더 하나의 자리", "", "superseded") + REST)
    assert.deepEqual(notes(archived.err, "ADR_NOT_RECORD"), [], archived.err)
    assert.deepEqual(notes(archived.err, "ADR_TYPE_MISSING"), [], archived.err)

    const root = repo({ "docs/adr/001-a.md": adr("ADR-001", "로그 폴더 하나의 자리") + REST })
    const plain = run(root, "check")
    assert.deepEqual(notes(plain.err, "ADR_NOT_RECORD"), [])
    assert.deepEqual(notes(plain.err, "ADR_TYPE_MISSING"), [])
  })
})

test("같은 번호가 여러 ADR 폴더에 있으면 자기 참조로 단정하지 않는다", () => {
  const root = repo({
    "docs/adr/001-a.md": adr("ADR-001", "가", "ADR-001 을 본다.\n"),
    "modules/api/docs/adr/001-b.md": adr("ADR-001", "나", "ADR-001 을 본다.\n"),
  })
  const r = run(root, "check", "--adr-dir", "docs/adr", "--adr-dir", "modules/api/docs/adr")
  assert.equal(r.code, 1)
  assert.deepEqual(r.out, [
    "docs/adr/001-a.md:4: ADR_UNLINKED ADR-001 → 후보: docs/adr/001-a.md, modules/api/docs/adr/001-b.md",
    "modules/api/docs/adr/001-b.md:4: ADR_UNLINKED ADR-001 → 후보: modules/api/docs/adr/001-b.md, docs/adr/001-a.md",
  ])
})
