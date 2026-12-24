#!/usr/bin/env node
// 검사기 출력의 지적을 한 줄 한 지적(JSON Lines)으로 남기고, 리포트 집계와 후속 범위 대조를 그 데이터로 한다.
//
// 리포트에 합계만 남기면 나중에 다시 돌린 결과와 어느 지적이 달라졌는지 알 수 없다.
// 사용자가 승인한 정리 범위를 다시 확인하려면 지적마다 파일, 줄, 규칙, 원문 해시가 있어야 한다.
//
// 사용법 (검사 대상 저장소 루트에서 실행한다):
//   <검사기> | node findings.ts record --checker <이름> --checker-version <버전> --out <파일.jsonl> [--append]
//   node findings.ts summary <파일.jsonl> [--by rule|file]
//   node findings.ts compare <승인한.jsonl> <다시 돈.jsonl>
//
// record 는 표준 입력의 검사기 출력에서 지적 줄을 읽는다. 읽는 꼴은 아래 셋이다.
//     <파일>:<줄>  실패|경고 [<규칙>] <설명>    korean-check 의 가독성 검사. `제안` 줄은 지적이 아니라 뺀다
//     <파일>:<줄>: [WARN |경고: ]<설명>        static_check, korean-check 의 금지어 검사. 접두사가 있으면 경고다
//     <파일.md>: <설명>                         줄 번호 없는 파일 단위 지적
//   규칙은 설명 첫 낱말이 대문자 코드면 그 코드, 아니면 설명에서 ` (`, ` →`, ` —` 앞까지다.
//   해석하지 못한 줄은 표준 오류에 개수와 함께 낸다. 버리면 합계가 조용히 줄어든다.
//   `--append` 가 없으면 파일을 새로 쓴다. 검사기 둘을 한 파일에 모을 때 두 번째부터 붙인다.
//
// 한 줄의 필드: commit, checker, checkerVersion, file, line, rule, severity(fail|warn), textHash, message
//   commit 은 `git rev-parse HEAD`, textHash 는 기록할 때 그 줄 원문의 sha256 앞 16자리다.
//   줄 번호가 없거나 파일을 읽지 못하면 line 과 textHash 는 null 이다.
//
// summary 는 데이터에서 기준 커밋, 검사기, 건수, 파일 수, 규칙이나 파일별 건수를 Markdown 표로 낸다.
// 리포트의 합계는 이 출력을 옮긴다. 직접 세지 않는다.
//
// compare 는 두 데이터를 파일, 규칙, 원문 해시로 맞춰 본다. 줄 번호는 앞줄 수정으로 밀리므로 키에 넣지 않는다.
//   원문 해시가 없는 지적만 줄 번호로 맞춘다. 같은 키가 여러 건이면 건수로 맞춘다.
//   검사기 버전이 다르면 표준 오류에 안내한다. 차이가 버전 때문일 수 있다.
//
// 종료 코드
//     0  record, summary 성공. compare 는 승인한 범위 밖의 새 지적이 없다
//     1  compare 에서 새 지적이 있다
//     2  실행 실패(인자 오류, Git 저장소 밖, 읽지 못한 데이터)

import { createHash } from "node:crypto"
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { isMain, readStdin, spawnSync, splitLines, strip, write } from "./text.ts"

export type Finding = {
  commit: string
  checker: string
  checkerVersion: string
  file: string
  line: number | null
  rule: string
  severity: "fail" | "warn"
  textHash: string | null
  message: string
}

type Parsed = Pick<Finding, "file" | "line" | "rule" | "severity" | "message">

const READABILITY = /^(.+?):(\d+) {2}(실패|경고|제안) \[([A-Z][A-Z0-9_]*)\] (.*)$/
const LINE = /^(.+?):(\d+): (.*)$/
const FILE_ONLY = /^(.+?\.md): (.*)$/
const CODE = /^([A-Z][A-Z0-9_]{2,})(?:\s|$)/
// static_check 의 `WARN `, korean-style-check 의 `경고: ` 는 경고 줄이다
const WARN = /^(?:WARN |경고: )/

// 설명에서 규칙 이름을 뽑는다. 대문자 코드가 앞에 있으면 그 코드다.
export function ruleOf(message: string): string {
  const code = CODE.exec(message)
  if (code) return code[1]
  const cut = message.search(/ \(| →| —/)
  return strip(cut < 0 ? message : message.slice(0, cut))
}

// 검사기 출력 한 줄을 지적으로 읽는다. 지적이 아니면 null, 해석하지 못하면 undefined 다.
export function parseLine(raw: string): Parsed | null | undefined {
  const line = raw.replace(/\s+$/, "")
  if (!line) return null
  let m = READABILITY.exec(line)
  if (m) {
    if (m[3] === "제안") return null
    return { file: m[1], line: Number(m[2]), rule: m[4], severity: m[3] === "경고" ? "warn" : "fail", message: m[5] }
  }
  m = LINE.exec(line) ?? FILE_ONLY.exec(line)
  if (!m) return undefined
  const hasLine = m.length === 4
  let message = hasLine ? m[3] : m[2]
  let severity: Finding["severity"] = "fail"
  const warn = WARN.exec(message)
  if (warn) {
    severity = "warn"
    message = message.slice(warn[0].length)
  }
  return { file: m[1], line: hasLine ? Number(m[2]) : null, rule: ruleOf(message), severity, message }
}

function git(...args: string[]): string | null {
  const done = spawnSync("git", args, { encoding: "utf8" })
  return done.status === 0 ? strip(done.stdout) : null
}

// git 이 내는 루트는 심볼릭 링크를 푼 경로다. 파일의 폴더도 풀어야 견줄 수 있다. 파일 자체가 링크면 그 이름을 남긴다
function realParent(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path))
  } catch {
    return path
  }
}

// 저장소 안의 절대 경로는 루트 기준 상대 경로로 바꾼다. 같은 파일이 두 이름으로 세어지지 않게 한다.
function normalize(file: string, root: string): string {
  const abs = resolve(file)
  // 적힌 경로가 이미 저장소 안이면 그 이름을 쓴다. 저장소 안의 링크를 풀면 밖의 경로가 될 수 있다
  for (const path of [abs, realParent(abs)]) {
    const rel = relative(root, path)
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/")
  }
  return file
}

export function textHash(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`
}

function hashAt(file: string, line: number | null, cache: Map<string, string[] | null>): string | null {
  if (line === null) return null
  if (!cache.has(file)) {
    try {
      cache.set(file, splitLines(readFileSync(file).toString("utf8")))
    } catch {
      cache.set(file, null)
    }
  }
  const text = cache.get(file)?.[line - 1]
  return text === undefined ? null : textHash(text)
}

export function readFindings(path: string): Finding[] {
  return splitLines(readFileSync(path, "utf8"))
    .filter((line) => strip(line))
    .map((line) => JSON.parse(line) as Finding)
}

function option(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  // 값을 빠뜨리면 다음 옵션이 값 자리에 온다
  return i < 0 || argv[i + 1]?.startsWith("--") ? undefined : argv[i + 1]
}

function record(argv: string[]): number {
  const checker = option(argv, "--checker")
  const checkerVersion = option(argv, "--checker-version")
  const out = option(argv, "--out")
  if (!checker || !checkerVersion || !out) {
    write(2, "사용법 오류: --checker, --checker-version, --out 이 모두 필요하다.\n")
    return 2
  }
  const root = git("rev-parse", "--show-toplevel")
  const commit = git("rev-parse", "HEAD")
  if (root === null || commit === null) {
    write(2, "사용법 오류: 커밋이 있는 Git 저장소 안에서 실행해야 한다.\n")
    return 2
  }

  const cache = new Map<string, string[] | null>()
  const rows: Finding[] = []
  const unparsed: string[] = []
  for (const raw of splitLines(readStdin())) {
    const parsed = parseLine(raw)
    if (parsed === null) continue
    if (parsed === undefined) {
      unparsed.push(raw)
      continue
    }
    const file = normalize(parsed.file, root)
    rows.push({ commit, checker, checkerVersion, ...parsed, file, textHash: hashAt(resolve(root, file), parsed.line, cache) })
  }

  const body = rows.map((row) => `${JSON.stringify(row)}\n`).join("")
  if (argv.includes("--append")) appendFileSync(out, body)
  else writeFileSync(out, body)

  const files = new Set(rows.map((row) => row.file)).size
  write(1, `기록: ${rows.length}건, ${files}개 파일 → ${out}\n`)
  if (unparsed.length) write(2, `해석하지 못한 줄 ${unparsed.length}개 (데이터에 넣지 않았다):\n${unparsed.map((l) => `  ${l}`).join("\n")}\n`)
  return 0
}

function countBy(rows: Finding[], key: (row: Finding) => string): [string, number][] {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

const cell = (text: string) => text.replace(/\|/g, "\\|")

export function summarize(rows: Finding[], by: "rule" | "file" = "rule"): string {
  const commits = [...new Set(rows.map((row) => row.commit.slice(0, 12)))]
  const checkers = [...new Set(rows.map((row) => `${row.checker} ${row.checkerVersion}`))]
  let out = "| 항목 | 값 |\n| --- | --- |\n"
  out += `| 기준 커밋 | ${commits.map((c) => `\`${c}\``).join(", ") || "없음"} |\n`
  out += `| 검사기 | ${checkers.map(cell).join(", ") || "없음"} |\n`
  out += `| 지적 | ${rows.length}건 |\n`
  out += `| 파일 | ${new Set(rows.map((row) => row.file)).size}개 |\n`
  const head = by === "file" ? "파일" : "규칙"
  out += `\n| ${head} | 건수 |\n| --- | ---: |\n`
  for (const [name, n] of countBy(rows, (row) => (by === "file" ? row.file : row.rule))) out += `| ${by === "file" ? `\`${name}\`` : cell(name)} | ${n} |\n`
  return out
}

function summary(argv: string[]): number {
  const at = argv.indexOf("--by")
  const by = at < 0 ? "rule" : argv[at + 1]
  const [path, ...extra] = at < 0 ? argv : argv.toSpliced(at, 2)
  if (!path || path.startsWith("--") || extra.length || (by !== "rule" && by !== "file")) {
    write(2, "사용법 오류: summary <파일.jsonl> [--by rule|file]\n")
    return 2
  }
  write(1, summarize(readFindings(path), by))
  return 0
}

const keyOf = (row: Finding) => [row.file, row.rule, row.textHash ?? `line:${row.line}`].join("\0")
const where = (row: Finding) => `${row.file}${row.line === null ? "" : `:${row.line}`} ${row.rule}`

// 두 데이터를 키의 건수로 맞춘다. 앞 데이터에만 남은 몫이 사라짐, 뒤에만 있는 몫이 새로 생김이다.
export function diff(approved: Finding[], current: Finding[]): { kept: number; gone: Finding[]; added: Finding[] } {
  const left = new Map<string, Finding[]>()
  for (const row of approved) left.set(keyOf(row), [...(left.get(keyOf(row)) ?? []), row])
  let kept = 0
  const added: Finding[] = []
  for (const row of current) {
    const same = left.get(keyOf(row))
    if (same?.length) {
      same.shift()
      kept += 1
    } else added.push(row)
  }
  return { kept, gone: [...left.values()].flat(), added }
}

function compare(argv: string[]): number {
  if (argv.length !== 2) {
    write(2, "사용법 오류: compare <승인한.jsonl> <다시 돈.jsonl>\n")
    return 2
  }
  const [approved, current] = argv.map(readFindings)
  const versions = (rows: Finding[]) => [...new Set(rows.map((row) => `${row.checker} ${row.checkerVersion}`))].sort().join(", ")
  if (versions(approved) !== versions(current)) write(2, `안내: 검사기 버전이 다르다 (${versions(approved) || "없음"} → ${versions(current) || "없음"}). 차이가 버전 때문일 수 있다.\n`)
  const { kept, gone, added } = diff(approved, current)
  let out = "| 구분 | 건수 |\n| --- | ---: |\n"
  out += `| 그대로 남음 | ${kept} |\n| 사라짐 | ${gone.length} |\n| 새로 생김 | ${added.length} |\n`
  if (added.length) out += `\n새로 생김 (승인한 범위 밖):\n${added.map((row) => `  ${where(row)}`).join("\n")}\n`
  if (gone.length) out += `\n사라짐:\n${gone.map((row) => `  ${where(row)}`).join("\n")}\n`
  write(1, out)
  return added.length ? 1 : 0
}

export function main(argv: string[]): number {
  const [command, ...rest] = argv
  try {
    if (command === "record") return record(rest)
    if (command === "summary") return summary(rest)
    if (command === "compare") return compare(rest)
  } catch (error) {
    write(2, `실행 오류: ${(error as Error).message}\n`)
    return 2
  }
  write(2, "사용법 오류: record, summary, compare 중 하나를 준다.\n")
  return 2
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
