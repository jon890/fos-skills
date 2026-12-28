// 생산 코드가 작업 폴더 이름을 글자로 만들거나 비교하면 실패한다.
// 주석과 테스트, 한글이 든 리터럴은 대상이 아니다. paths.ts 의 상수를 글자로 되돌리면 저장소 검사가 실패한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join, relative, sep } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "../../../..")
const ROOTS = ["extensions", "modules", "scripts", "skills", "githooks"]
// docs 는 저장소 바로 아래만 건너뛴다. scripts/docs 같은 코드 폴더는 본다.
const SKIP_DIR = new Set(["tests", "node_modules"])
const CODE = new Set([".ts", ".js", ".mjs"])
const HANGUL = /[\uAC00-\uD7A3]/
// `/` 앞에 이 글자가 있으면 나눗셈이 아니라 정규식이다. `[` 는 배열 원소의 정규식이다.
const REGEX_AFTER_CHAR = new Set("([,=:[!&|?{};+-*%<>~^")
const REGEX_AFTER_WORD = /(?:^|[^\w$])(?:return|typeof|case|in|of|void|yield|await|delete|throw|new|else|do)$/

// 이름 모듈과, 그 모듈을 불러올 수 없거나 경로가 아닌 세 파일만 글자를 둔다.
const ALLOW = new Set([
  "skills/orch/scripts/lib/work-folder.ts",
  // modules/kit 은 orch 를 import 할 수 없다. 오류 문구가 계산한 경로를 말한다.
  "modules/kit/real-home-guard.ts",
  // 다른 스킬은 orch 를 import 할 수 없다.
  "skills/harness-cleanup/scripts/target_files.ts",
  // 가림 낱말이라 경로를 만들거나 폴더를 비교하지 않는다.
  "scripts/team-export/neutral-wording.ts",
])

type Piece = { body: string; at: number }

function opensRegex(source: string, i: number, prev: string): boolean {
  if (prev === "" || REGEX_AFTER_CHAR.has(prev)) return true
  return /[\w$]/.test(prev) && REGEX_AFTER_WORD.test(source.slice(Math.max(0, i - 12), i).trimEnd())
}

function readRegex(source: string, i: number): { body: string; at: number; next: number } | null {
  let j = i + 1
  let inClass = false
  while (j < source.length && source[j] !== "\n") {
    const c = source[j]
    if (c === "\\") j += 2
    else if (c === "[") {
      inClass = true
      j++
    } else if (c === "]") {
      inClass = false
      j++
    } else if (c === "/" && !inClass) {
      const next = j + 1
      let end = next
      while (end < source.length && /[a-z]/.test(source[end])) end++
      return { body: source.slice(i + 1, j), at: i + 1, next: end }
    } else j++
  }
  return null
}

// 문자열, 템플릿 정적 조각, 정규식 본문. 한글이 든 리터럴은 통째로 뺀다.
function literalBodies(source: string): Piece[] {
  const out: Piece[] = []
  const templates: number[] = []
  const groups: Piece[][] = []
  let i = 0
  let prev = ""
  const finish = (parts: Piece[]) => {
    if (!parts.some((part) => HANGUL.test(part.body))) out.push(...parts)
  }
  const readTemplate = (from: number): number => {
    const group = groups[groups.length - 1]
    let j = from
    while (j < source.length) {
      const c = source[j]
      if (c === "\\") j += 2
      else if (c === "`") {
        group.push({ body: source.slice(from, j), at: from })
        return j + 1
      } else if (c === "$" && source[j + 1] === "{") {
        group.push({ body: source.slice(from, j), at: from })
        templates.push(0)
        return j + 2
      } else j++
    }
    group.push({ body: source.slice(from, j), at: from })
    return j
  }
  while (i < source.length) {
    const c = source[i]
    if (c === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i)
      i = nl < 0 ? source.length : nl
    } else if (c === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2)
      i = close < 0 ? source.length : close + 2
    } else if (c === "/" && opensRegex(source, i, prev)) {
      const read = readRegex(source, i)
      if (read) {
        if (!HANGUL.test(read.body)) out.push({ body: read.body, at: read.at })
        i = read.next
        prev = "/"
      } else {
        prev = c
        i++
      }
    } else if (c === "'" || c === '"') {
      let j = i + 1
      while (j < source.length && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1
      const body = source.slice(i + 1, j)
      if (!HANGUL.test(body)) out.push({ body, at: i + 1 })
      i = j + (j < source.length ? 1 : 0)
      prev = c
    } else if (c === "`") {
      groups.push([])
      const before = templates.length
      i = readTemplate(i + 1)
      if (templates.length === before) finish(groups.pop() ?? [])
      prev = templates.length > before ? "{" : "`"
    } else if (templates.length > 0 && c === "{") {
      templates[templates.length - 1]++
      prev = c
      i++
    } else if (templates.length > 0 && c === "}") {
      if (templates[templates.length - 1] === 0) {
        templates.pop()
        const before = templates.length
        i = readTemplate(i + 1)
        if (templates.length === before) finish(groups.pop() ?? [])
        prev = templates.length > before ? "{" : "`"
      } else {
        templates[templates.length - 1]--
        prev = c
        i++
      }
    } else {
      if (!/\s/.test(c)) prev = c
      i++
    }
  }
  while (groups.length > 0) finish(groups.pop() ?? [])
  return out
}

// `.orch` 와 `.foreman` 이고, 앞이 글자·숫자·`_`·`.` 이면 빠진다. `\n` 처럼 이스케이프 뒤는 잡는다. 뒤가 글자·숫자·`_`·`-` 이면 빠진다.
function folderHits(source: string): number[] {
  const found: number[] = []
  for (const { body, at } of literalBodies(source)) {
    for (const { 0: name, index } of body.matchAll(/\.(?:orch|foreman)/g)) {
      const next = body[index + name.length] ?? ""
      const prev = index > 0 ? body[index - 1] : ""
      const escaped = index >= 2 && body[index - 2] === "\\" && (prev === "n" || prev === "r" || prev === "t")
      const prevSkip = /[A-Za-z0-9_.]/.test(prev)
      const nextSkip = /[A-Za-z0-9_-]/.test(next)
      if (!nextSkip && (escaped || !prevSkip)) found.push(at + index)
    }
  }
  return found
}

function hitLines(source: string): number[] {
  return folderHits(source).map((index) => source.slice(0, index).split("\n").length)
}

function filesUnder(dir: string, root = repo): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "docs" && relative(root, dir) === "") return []
    if (SKIP_DIR.has(entry.name)) return []
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return filesUnder(path, root)
    if (!entry.isFile() || !CODE.has(extname(entry.name))) return []
    if (/\.(?:spec|test)\.(?:ts|js|mjs)$/.test(entry.name)) return []
    return [path]
  })
}

function posix(path: string): string {
  return relative(repo, path).split(sep).join("/")
}

test("폴더 글자를 문자열과 정규식에서 가린다", () => {
  assert.deepEqual(hitLines(`const x = join(root, ".orch")`), [1])
  assert.deepEqual(hitLines(`const x = join(root, ".foreman/board.json")`), [1])
  assert.deepEqual(hitLines("const f = `.foreman-last-used`"), [])
  assert.deepEqual(hitLines(`const msg = "보드는 .orch 아래에 있다"`), [])
  assert.deepEqual(hitLines(`const name = deps.orchDir`), [])
  assert.deepEqual(hitLines(`const quoted = "deps.orchDir"`), [])
  assert.deepEqual(hitLines("const f = `.orch-last-used`"), [])
  assert.deepEqual(hitLines(`const lock = ".orch-hook-trust.lock"`), [])
  assert.deepEqual(hitLines(`const v = "mark.orch"`), [])
  assert.deepEqual(hitLines("const re = /\\.orch\\//"), [1])
  assert.deepEqual(hitLines('const text = "\\n.orch/\\n"'), [1])
  assert.deepEqual(hitLines('const re = /https?:\\/\\//; const x = ".orch"'), [1])
  assert.deepEqual(hitLines('const re = /\\/\\*[\\s\\S]*?\\*\\//\nconst x = ".orch"'), [2])
})

test("생산 코드의 폴더 글자는 모듈과 예외 셋에만 있다", () => {
  const found = ROOTS.flatMap((name) => filesUnder(join(repo, name))).flatMap((path) => {
    const rel = posix(path)
    if (ALLOW.has(rel)) return []
    const source = readFileSync(path, "utf8")
    return folderHits(source).map((index) => `${rel}:${source.slice(0, index).split("\n").length}`)
  })
  assert.deepEqual(found, [])
})

// 작업 폴더 안의 폴더를 mkdir -p 로 만들면, 이름이 바뀌는 사이에 옛 자리의 최상위 폴더가 다시 생긴다. makeFolder 와 상태 구간만 만든다
const FOLDER_PATH = /\b(?:orchDir|pathOf|trackedFile|trackedPath|boardPath|boardPathIn|defaultBoardPath)\(/

const folderMakers = (source: string): number[] =>
  source.split("\n").flatMap((line, index, lines) => {
    if (!/\bmkdirSync\(.*recursive: true/.test(line)) return []
    const name = /\bmkdirSync\((?:dirname\()?(\w+)/.exec(line)?.[1]
    const made = name && lines.slice(0, index).findLast((one) => new RegExp(`\\b(?:const|let) ${name}\\b.*=`).test(one))
    return FOLDER_PATH.test(line) || (made && FOLDER_PATH.test(made)) ? [index + 1] : []
  })

test("작업 폴더 안의 폴더를 mkdir -p 로 직접 만드는 코드가 없다", () => {
  assert.deepEqual(folderMakers('mkdirSync(join(orchDir(repo), "a"), { recursive: true })'), [1])
  assert.deepEqual(folderMakers('const file = pathOf("config", repo)\nmkdirSync(dirname(file), { recursive: true })'), [2])
  assert.deepEqual(folderMakers('const file = join(tmpdir(), "a")\nmkdirSync(dirname(file), { recursive: true })'), [])
  const found = ROOTS.flatMap((name) => filesUnder(join(repo, name))).flatMap((path) => folderMakers(readFileSync(path, "utf8")).map((line) => `${posix(path)}:${line}`))
  assert.deepEqual(found, [])
})

test("저장소 바로 아래 docs 만 건너뛰고 scripts/docs 의 폴더 글자는 잡는다", () => {
  const root = mkdtempSync(join(tmpdir(), "work-folder-"))
  const caught = join(root, "scripts/docs/board-shot/demo.ts")
  const skipped = join(root, "docs/keep.ts")
  mkdirSync(dirname(caught), { recursive: true })
  mkdirSync(dirname(skipped), { recursive: true })
  writeFileSync(caught, 'const dir = ".orch"\n')
  writeFileSync(skipped, 'const dir = ".orch"\n')
  try {
    const found = filesUnder(root, root).map((path) => relative(root, path).split(sep).join("/"))
    assert.deepEqual(found, ["scripts/docs/board-shot/demo.ts"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("예외로 남긴 파일은 폴더 글자를 갖고 있다", () => {
  for (const rel of ALLOW) {
    if (rel === "skills/orch/scripts/lib/work-folder.ts") continue
    assert.ok(folderHits(readFileSync(join(repo, rel), "utf8")).length > 0, rel)
  }
})
