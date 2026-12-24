#!/usr/bin/env node
// 사람이 읽는 문서에 새로 쓰거나 고친 긴 문단과 긴 표 칸이 있으면 실패한다. CI 에서는 long-blocks.spec.ts 가 저장소 전체에 같은 판정을 돌린다.
//
// 사용: node scripts/repo-checks/long-blocks.ts            긴 문단과 칸을 찾는다
//       node scripts/repo-checks/long-blocks.ts --record   지금 있는 것을 모두 옛 문장 목록에 적는다
//
// 대상: docs/ 아래의 .md, 루트와 스킬, 구성 요소의 README.md. 에이전트가 읽는 지침과 양식, CHANGELOG 는 보지 않는다.
// 길이를 세는 법과 임계값은 korean-check 의 check-readability.ts(shownBlocks, BLOCK_LIMITS)가 갖는다.
//
// 옛 문장을 막지 않는 방법: 검사를 들여올 때 이미 길었던 문단과 칸의 지문을 long-blocks.json 에 적어 두고, 거기 있으면 통과시킨다.
//   지문은 화면에 보이는 글자로 만든다. 문단을 옮기거나 줄바꿈과 링크 주소만 바꾸면 그대로고, 글자를 고치면 달라져 새 문장으로 본다.
//   CI 는 커밋 하나만 얕게 받고 테스트는 git 을 띄우지 않아, 기준 브랜치와 비교하지 않고 목록으로 가린다.
//   줄여서 없어진 지문이 목록에 남아 있어도 실패하지 않는다. 문서를 고치는 PR 이 모두 이 파일을 고쳐 충돌하지 않게 하려는 것이다.
//
// --record 는 임계값을 바꿀 때나, 이 검사를 모르는 PR 이 main 에 긴 문장을 넣어 다른 PR 까지 막힐 때만 쓴다. 자기가 쓴 긴 문장을 넘기는 데 쓰지 않는다.
//
// 출력: `LONG <경로>:<줄> 문단 <글자 수>자(기준 N자)`, 표 칸은 `<몇>번째 칸`
// 종료 코드: 0 없다, 1 있다, 2 모르는 인자

import { createHash } from "node:crypto"
import { globSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BLOCK_LIMITS, type Block, isLong, shownBlocks } from "../../export-only-skills/korean-check/scripts/check-readability.ts"
import { isMain } from "../../modules/kit/is-main.ts"

const ROOT = join(import.meta.dirname, "..", "..")
export const LIST = "scripts/repo-checks/long-blocks.json"
const DOCS = ["README.md", "docs/**/*.md", "{skills,export-only-skills,extensions}/**/README.md"]
const ADVICE = "두세 문장마다 빈 줄로 나누고, 표 칸은 한두 문장으로 줄인다. 기준과 고친 예는 export-only-skills/korean-check/references/korean-style.md 에 있다"

export type Doc = { path: string; text: string }
// 문서 경로마다 옛 문장의 지문. 경로는 사람이 보기 위한 것이고 판정은 모든 지문을 한데 모아 한다
export type Known = Record<string, string[]>

export function fingerprint(block: Block): string {
  return createHash("sha256").update(`${block.code}\n${block.text}`).digest("hex").slice(0, 12)
}

const longBlocks = (doc: Doc): Block[] => shownBlocks(doc.text.split(/\r?\n/)).filter(isLong)

export function newLongBlocks(docs: Doc[], known: Known): string[] {
  const old = new Set(Object.values(known).flat())
  return docs.flatMap((doc) =>
    longBlocks(doc)
      .filter((block) => !old.has(fingerprint(block)))
      .map((block) => `LONG ${doc.path}:${block.line} ${block.code === "PARA" ? "문단" : `${block.cell}번째 칸`} ${block.text.length}자(기준 ${BLOCK_LIMITS[block.code]}자)`),
  )
}

export function record(docs: Doc[]): Known {
  const found = docs.map((doc) => [doc.path, [...new Set(longBlocks(doc).map(fingerprint))].sort()] as const)
  return Object.fromEntries(found.filter(([, ids]) => ids.length > 0))
}

// 문서 하나를 한 줄로 쓴다. 서로 다른 문서의 줄은 충돌하지 않는다
function formatKnown(known: Known): string {
  const rows = Object.entries(known).map(([path, ids]) => `  ${JSON.stringify(path)}: ${JSON.stringify(ids)}`)
  return `{\n${rows.join(",\n")}\n}\n`
}

export function readDocs(root = ROOT): Doc[] {
  return [...new Set(DOCS.flatMap((pattern) => globSync(pattern, { cwd: root, exclude: ["**/node_modules"] })))].sort().map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }))
}

export const readKnown = (root = ROOT): Known => JSON.parse(readFileSync(join(root, LIST), "utf8"))

function main(argv: string[]): number {
  if (argv.length === 1 && argv[0] === "--record") {
    writeFileSync(join(ROOT, LIST), formatKnown(record(readDocs())))
    return 0
  }
  if (argv.length) {
    process.stderr.write(`다루지 않는 인자다: ${argv.join(" ")}\n`)
    return 2
  }
  const lines = newLongBlocks(readDocs(), readKnown())
  process.stdout.write(lines.length ? `${lines.join("\n")}\n${ADVICE}\n` : "OK\n")
  return lines.length ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
