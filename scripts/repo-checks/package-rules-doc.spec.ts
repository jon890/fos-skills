// docs/code-architecture.md 가 파일 역할 표로 다시 자라지 않게 막는다.
// 이 문서는 폴더와 의존 규칙만 적는다(사용자 결정 2026-12-24). 파일 하나의 역할은 그 파일의 머리 주석이 갖는다.
//
// 표의 첫 칸이 파일을 가리키는 행을 찾는다. 아래 가운데 하나면 파일로 본다. 링크는 글과 주소를 모두 본다.
//   - 코드, 설정, 문서의 확장자로 끝난다
//   - 확장자가 없어도 저장소 루트나 skills/orch 기준으로 실제 파일이다(bin/orch 같은 진입)
// `<이름>.ts` 처럼 자리 표시로 적은 파일도 파일로 본다.
// `*.spec.ts` 처럼 `*` 가 든 이름 규칙과 코드 블록 안의 글은 보지 않는다.

import assert from "node:assert/strict"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { blankCode } from "../../modules/kit/code-fence.ts"
import { cellsOf, hasCellSeparator } from "../../modules/kit/markdown-tables.ts"

const ROOT = join(import.meta.dirname, "..", "..")
const DOC = "docs/code-architecture.md"
const BASES = ["", "skills/orch"]
const FILE_NAME = /[^/]\.(?:[cm]?[jt]s|[jt]sx|jsonc?|md|py|sh|ya?ml|toml|txt|html|css|svg|png)$/i

function isRepoFile(path: string): boolean {
  return BASES.some((base) => statSync(join(ROOT, base, path), { throwIfNoEntry: false })?.isFile() ?? false)
}

// 표의 첫 칸에 적힌 파일. 없으면 null 이다
function fileIn(cell: string): string | null {
  const words = cell
    .replace(/<[^<>]*>/g, "x")
    .split(/[\s`()[\],]+/)
    .map((word) => word.replace(/#.*$/, ""))
  return words.find((word) => word !== "" && !word.includes("*") && (FILE_NAME.test(word) || isRepoFile(word))) ?? null
}

function fileRows(markdown: string): string[] {
  return blankCode(markdown.split("\n")).flatMap((line, at) => {
    const file = hasCellSeparator(line) ? fileIn(cellsOf(line)[0]) : null
    return file === null ? [] : [`${DOC}:${at + 1}: ${file}`]
  })
}

describe("코드 구조 문서", () => {
  test("표의 첫 칸에 파일 하나를 적은 행이 없다", () => {
    const rows = fileRows(readFileSync(join(ROOT, DOC), "utf8"))
    assert.deepEqual(rows, [], "이 문서의 표에는 폴더만 적는다. 파일의 역할은 그 파일의 머리 주석에 적고, 옮기면 안 되는 자리처럼 파일을 적어야 하는 규칙은 표가 아니라 목록에 적는다")
  })

  const rejected: [string, string][] = [
    ["백틱으로 적은 스크립트", "| `scripts/run-tests.ts` | 검증 명령 |"],
    ["백틱 없이 적은 파일 이름", "| commands.ts | 명령 표 |"],
    ["파일로 가는 링크", "| [명령 표](../skills/orch/scripts/lib/commands.ts) | 명령 표 |"],
    ["절까지 가리키는 링크", "| [기여](contributing.md#테스트) | 테스트 방법 |"],
    ["확장자가 없는 진입 파일", "| `bin/orch` | 실행기 |"],
    ["orch 폴더 기준으로 적은 파일", "| `bin/docker-label` | docker 래퍼 |"],
    ["자리 표시가 든 파일 이름", "| `<스킬>/SKILL.md` | 스킬 절차 |"],
    ["이름이 자리 표시인 파일", "| `scripts/<이름>.ts` | 명령 |"],
    ["폴더와 함께 적은 파일", "| `modules/kit/`, `modules/file-lock.ts` | 공용 코드 |"],
    ["줄 머리의 `|` 를 생략한 행", "`package.json` | 의존"],
  ]
  for (const [name, row] of rejected) test(`막는다: ${name}`, () => assert.equal(fileRows(row).length, 1, row))

  const accepted: [string, string][] = [
    ["폴더", "| `modules/kit/` | 도우미의 원본 |"],
    ["점으로 시작하는 폴더", "| `.claude-plugin/` | 매니페스트 |"],
    ["끝의 `/` 가 없는 폴더", "| `modules/kit` | 도우미의 원본 |"],
    ["자리 표시가 든 폴더", "| `scripts/<명령 묶음>/` | 사용자 명령 |"],
    ["이름 규칙", "| `*.spec.ts` | node 테스트 |"],
    ["첫 칸이 아닌 자리의 파일", "| `scripts/` | 맨 위에는 `scripts/run-tests.ts` 만 둔다 |"],
    ["목록에 적은 파일", "- `skills/orch/scripts/lib/commands.ts`: 옮기지 않는다"],
    ["코드 블록 안의 표", "```\n| `a.ts` | 예시 |\n```"],
  ]
  for (const [name, text] of accepted) test(`막지 않는다: ${name}`, () => assert.deepEqual(fileRows(text), []))
})
