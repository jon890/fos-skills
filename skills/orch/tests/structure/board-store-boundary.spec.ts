// orch 가 보드를 board.ts CLI 로 띄우지 않고 보드 저장소(modules/work-board/store.ts)로만 읽고 쓰는지 코드 글로 본다(보드 저장소 스펙 REQ4, REQ5).
// 주석은 빼고 본다. 예전 이름을 설명하는 주석까지 막으면 바뀐 까닭을 적을 수 없다
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const ORCH = fileURLToPath(new URL("../..", import.meta.url))
const SCRIPTS = join(ORCH, "scripts")

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sources(path)
    return /\.(ts|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".spec.ts") ? [path] : []
  })
}

// 줄 주석과 블록 주석을 지운 코드 글. 글자열 안의 `//`(주소 따위)는 앞이 공백이나 줄 처음일 때만 주석으로 본다
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|\s)\/\/.*$/, "$1"))
    .join("\n")
}

// 보드 도움말이 코디네이터에게 보이는 명령 예시. 자리 표시가 든 글이라 실행할 수 없어 경로 검사에서 뺀다
const HELP_EXAMPLE = "node <플러그인 폴더>/extensions/work-board/bin/board.ts"

const FORBIDDEN: [string, RegExp][] = [
  ["board.ts CLI 경로나 import", /bin\/board\.ts/],
  ["BOARD_BIN 덮어쓰기", /\bBOARD_BIN\b/],
  ["staleBoardWrite", /\bstaleBoardWrite\b/],
  ["지문 옵션(--if-rev, --if-pr-rev, --if-design)", /--if-(?:rev|pr-rev|design)\b/],
  ["--board-bin 옵션", /['"`]--board-bin['"`]|['"]board-bin['"]\s*:/],
  ["비지 않은 지문(guard)", /\bguard\s*:\s*\{\s*(?:rev|prRev|design)\b/],
]

test("orch 스크립트는 board.ts 를 띄우거나 import 하지 않고, 지문 옵션과 BOARD_BIN 과 비지 않은 지문을 쓰지 않는다", () => {
  const found: string[] = []
  for (const path of sources(SCRIPTS)) {
    const text = code(path).replace(HELP_EXAMPLE, "")
    for (const [name, pattern] of FORBIDDEN) if (pattern.test(text)) found.push(`${relative(ORCH, path)}: ${name}`)
  }
  assert.deepEqual(found, [])
})

test("루프 단계 준비 테스트는 BOARD_BIN 을 주지 않는다", () => {
  assert.doesNotMatch(readFileSync(join(ORCH, "scripts/loop/orch-loop-step-ready.spec.ts"), "utf8"), /\bBOARD_BIN\b/)
})

test("검사기는 주석 밖의 board.ts 경로와 비지 않은 지문을 잡고 주석 속 설명은 넘긴다", () => {
  const sample = (text: string) =>
    FORBIDDEN.filter(([, pattern]) =>
      pattern.test(
        text
          .split("\n")
          .map((line) => line.replace(/(^|\s)\/\/.*$/, "$1"))
          .join("\n"),
      ),
    ).map(([name]) => name)
  assert.deepEqual(sample("// 예전에는 extensions/work-board/bin/board.ts 를 띄웠다\nconst a = 1"), [])
  assert.deepEqual(sample("spawnSync('node', ['extensions/work-board/bin/board.ts'])"), ["board.ts CLI 경로나 import"])
  assert.deepEqual(sample("const op = { kind: 'feature-advance', guard: { rev: 'x' } }"), ["비지 않은 지문(guard)"])
  assert.deepEqual(sample("const op = { kind: 'feature-advance', guard: {} }"), [])
})

test("테스트용 쓰기 자리(boardWriteSeam)는 운영 코드에서 비어 있고, 운영 스크립트 어디에서도 채우지 않는다", async () => {
  const { boardWriteSeam } = await import("../../scripts/lib/board/board-file.ts")
  assert.equal(boardWriteSeam.before, undefined)
  const setters = sources(SCRIPTS)
    .filter((path) => /\bboardWriteSeam\s*\.\s*before\s*=(?!=)/.test(code(path)))
    .map((path) => relative(ORCH, path))
  assert.deepEqual(setters, [])
})
