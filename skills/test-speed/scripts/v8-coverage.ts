#!/usr/bin/env node
// NODE_V8_COVERAGE 폴더의 원시 기록을 줄 단위로 합쳐 영역별 줄 커버리지와 얕은 파일 목록을 낸다.
// test-speed 에서 테스트를 지우거나 옮기기 전과 뒤에 확인 범위가 줄었는지 잴 때 쓴다. 내보내는 스킬의 스크립트라 Node 내장 모듈만 쓴다.
//
// 사용: node v8-coverage.ts <coverage 폴더> [--repo DIR] [--depth N] [--include REGEX] [--shallow PCT] [--json OUT]
//   <coverage 폴더>  NODE_V8_COVERAGE 로 받은 폴더. 예: NODE_V8_COVERAGE=/tmp/cov node scripts/run-tests.ts
//   --repo     저장소 루트. 기본은 지금 폴더의 git 최상위
//   --depth    영역을 경로 앞 몇 마디로 묶을지. 기본 2(예: skills/orch)
//   --include  잴 파일 경로(저장소 기준)를 정규식으로 좁힌다. 기본은 git 이 추적하는 제품 코드 전부
//   --shallow  이 비율(%) 아래인 파일을 얕은 파일 목록에 낸다. 기본 50
//   --json     파일마다 실행 줄, 덮인 줄, 불러왔는지를 JSON 으로 남긴다. 전후를 비교할 때 쓴다
//
// 왜 필요한가: node --experimental-test-coverage 는 테스트를 돈 프로세스 안만 잰다. 테스트가 띄운 자식 프로세스는
//   NODE_V8_COVERAGE 를 물려받아 프로세스마다 JSON 을 남기므로, 그 기록을 모두 합쳐야 실제로 덮인 줄이 나온다.
// 제품 코드: git ls-files 가운데 .ts .mts .cts .js .mjs .cjs 이고, 테스트 파일(.spec. .test.)과
//   tests, test, __tests__, fixtures, node_modules 폴더 아래가 아닌 파일이다.
// 줄 세기: 빈 줄, 주석, 닫는 괄호만 있는 줄, 타입만 있는 줄은 실행 줄에서 뺀다. 한 기록 안에서는 줄의 첫 글자를 덮는
//   가장 좁은 범위의 실행 횟수를 쓰고, 기록끼리는 한 번이라도 실행된 줄을 합친다.
//   V8 의 위치는 UTF-16 단위이고 Node 의 타입 지우기는 위치를 바꾸지 않아 .ts 원문의 문자열 위치와 맞는다.
// 저장소 밖 경로: 테스트가 임시 폴더로 복사해 돌린 스크립트는 경로 끝이 저장소 파일 경로와 같으면 그 파일로,
//   아니면 마지막 두 마디가 저장소에서 하나뿐일 때 그 파일로 맞춘다. 복사본이 남아 있고 내용이 다르면 맞추지 않는다.
// 신호로 끝난 프로세스(SIGKILL, 시간 초과로 죽인 자식)는 기록을 남기지 않는다. 그 프로세스만 돈 줄은 덮이지 않은 것으로 나온다.
//
// 출력: 표준 출력에 영역 표와 얕은 파일 표(Markdown), 표준 오류에 읽은 기록 수와 저장소 밖 경로를 맞춘 수.
// 종료 코드: 0 성공, 2 사용법 오류나 폴더를 읽지 못했다

import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as nodeModule from "node:module"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isMain } from "../../../modules/kit/is-main.ts"

export type Options = { dir: string; repo: string | null; depth: number; include: RegExp | null; shallow: number; json: string | null }
export type Range = { startOffset: number; endOffset: number; count: number }
export type ScriptCoverage = { url: string; functions: { ranges: Range[] }[] }
export type FileResult = { exec: number; covered: number; loaded: boolean }
export type Collected = { files: Map<string, Set<number>>; records: number; mapped: number }

const USAGE = "사용: node v8-coverage.ts <coverage 폴더> [--repo DIR] [--depth N] [--include REGEX] [--shallow PCT] [--json OUT]"

export function parseArgs(argv: string[]): Options | string {
  const opts: Options = { dir: "", repo: null, depth: 2, include: null, shallow: 50, json: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (["--repo", "--depth", "--include", "--shallow", "--json"].includes(arg)) {
      const value = argv[++i]
      if (value === undefined) return `${arg} 에 값을 준다`
      if (arg === "--repo") opts.repo = resolve(value)
      else if (arg === "--json") opts.json = resolve(value)
      else if (arg === "--include") opts.include = new RegExp(value)
      else {
        const n = Number(value)
        if (arg === "--depth" && (!Number.isInteger(n) || n < 1)) return `--depth 는 1 이상의 정수다: ${value}`
        if (arg === "--shallow" && !(n >= 0 && n <= 100)) return `--shallow 는 0~100 이다: ${value}`
        if (arg === "--depth") opts.depth = n
        else opts.shallow = n
      }
    } else if (arg.startsWith("--")) return `모르는 인자: ${arg}`
    else if (opts.dir) return `coverage 폴더는 하나만 준다: ${arg}`
    else opts.dir = resolve(arg)
  }
  if (!opts.dir) return "coverage 폴더를 준다"
  return opts
}

export function isProduct(rel: string): boolean {
  if (!/\.(ts|mts|cts|js|mjs|cjs)$/.test(rel) || /\.d\.[cm]?ts$/.test(rel)) return false
  if (/\.(spec|test)\.[cm]?[jt]s$/.test(rel)) return false
  return !/(^|\/)(tests?|__tests__|fixtures|node_modules)\//.test(rel)
}

// TypeScript 파일은 Node 가 실행 전에 하는 것처럼 타입을 공백으로 지운다. 위치가 그대로라 V8 범위와 맞고,
// 여러 줄 타입 선언은 빈 줄이 되어 실행 줄에서 빠진다. Node 가 지우지 못하는 문법이거나 API 가 없으면 원문을 쓴다
export function stripTypes(rel: string, text: string): string {
  const strip = (nodeModule as { stripTypeScriptTypes?: (code: string) => string }).stripTypeScriptTypes
  if (!/\.[cm]?ts$/.test(rel) || typeof strip !== "function") return text
  try {
    return strip(text)
  } catch {
    return text
  }
}

// 실행 줄마다 [줄 번호(0부터), 첫 글자 위치] 를 낸다
export function executableLines(text: string): [number, number][] {
  const out: [number, number][] = []
  let pos = 0
  let inBlock = false
  text.split("\n").forEach((line, i) => {
    const s = line.trim()
    const start = pos + (line.length - line.trimStart().length)
    pos += line.length + 1
    if (inBlock) {
      if (s.includes("*/")) inBlock = false
      return
    }
    if (!s || s.startsWith("//") || s.startsWith("#!")) return
    if (s.startsWith("/*")) {
      if (!s.includes("*/")) inBlock = true
      return
    }
    if (/^[\])}]+[,;)]*$/.test(s)) return
    if (/^(export\s+)?(import\s+type\b|type\s+\w+.*=|interface\s)/.test(s)) return
    out.push([i, start])
  })
  return out
}

// 기록 하나에서 실행된 줄 번호를 낸다. 넓은 범위부터 칠해 좁은 범위의 횟수가 남게 한다
export function coveredLines(script: ScriptCoverage, lines: [number, number][]): Set<number> {
  const offsets = lines.map(([, at]) => at)
  const ranges = script.functions.flatMap((f) => f.ranges).sort((a, b) => b.endOffset - b.startOffset - (a.endOffset - a.startOffset))
  const counts = new Map<number, number>()
  for (const r of ranges) {
    for (let k = lowerBound(offsets, r.startOffset); k < offsets.length && offsets[k] < r.endOffset; k++) counts.set(k, r.count)
  }
  const out = new Set<number>()
  for (const [k, count] of counts) if (count > 0) out.add(lines[k][0])
  return out
}

function lowerBound(sorted: number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

// 기록의 url 을 저장소 기준 경로로 바꾼다. 저장소 밖 경로는 복사본으로 보고 저장소 파일에 맞춘다. 맞출 수 없으면 null
export class PathMatcher {
  private readonly prefix: string
  private readonly files: string[]
  private readonly read: (abs: string) => string | null
  private readonly tails = new Map<string, string>()
  private readonly cache = new Map<string, { rel: string | null; mapped: boolean }>()

  constructor(root: string, files: string[], read: (abs: string) => string | null) {
    this.files = files
    this.read = read
    this.prefix = `${root.replace(/\/$/, "")}/`
    const seen = new Map<string, number>()
    for (const f of files) seen.set(tail(f), (seen.get(tail(f)) ?? 0) + 1)
    for (const f of files) if (seen.get(tail(f)) === 1) this.tails.set(tail(f), f)
  }

  match(url: string): { rel: string | null; mapped: boolean } {
    const hit = this.cache.get(url)
    if (hit) return hit
    const result = this.resolve(url)
    this.cache.set(url, result)
    return result
  }

  private resolve(url: string): { rel: string | null; mapped: boolean } {
    if (!url.startsWith("file://") || url.includes("/node_modules/")) return { rel: null, mapped: false }
    let abs: string
    try {
      abs = fileURLToPath(url)
    } catch {
      return { rel: null, mapped: false }
    }
    if (abs.startsWith(this.prefix)) return { rel: abs.slice(this.prefix.length), mapped: false }
    const rel = this.files.find((f) => abs.endsWith(`/${f}`)) ?? this.tails.get(tail(abs)) ?? null
    if (rel === null) return { rel: null, mapped: false }
    const copy = this.read(abs)
    if (copy !== null && copy !== this.read(this.prefix + rel)) return { rel: null, mapped: false }
    return { rel, mapped: true }
  }
}

function tail(p: string): string {
  return p.split("/").slice(-2).join("/")
}

// 기록 폴더의 JSON 들을 읽어 파일마다 실행된 줄을 합친다
export function collect(records: Iterable<string>, matcher: PathMatcher, products: Set<string>, source: (rel: string) => string | null): Collected {
  const files = new Map<string, Set<number>>()
  const linesCache = new Map<string, [number, number][] | null>()
  let count = 0
  const mappedUrls = new Set<string>()
  for (const raw of records) {
    let data: { result?: ScriptCoverage[] }
    try {
      data = JSON.parse(raw)
    } catch {
      continue
    }
    count++
    for (const script of data.result ?? []) {
      const { rel, mapped } = matcher.match(script.url ?? "")
      if (rel === null || !products.has(rel)) continue
      if (!linesCache.has(rel)) {
        const text = source(rel)
        linesCache.set(rel, text === null ? null : executableLines(stripTypes(rel, text)))
      }
      const lines = linesCache.get(rel)
      if (!lines) continue
      if (mapped) mappedUrls.add(script.url)
      const set = files.get(rel) ?? new Set<number>()
      for (const n of coveredLines(script, lines)) set.add(n)
      files.set(rel, set)
    }
  }
  return { files, records: count, mapped: mappedUrls.size }
}

export function results(products: string[], collected: Collected, source: (rel: string) => string | null): Map<string, FileResult> {
  const out = new Map<string, FileResult>()
  for (const rel of products) {
    const text = source(rel)
    if (text === null) continue
    const lines = executableLines(stripTypes(rel, text))
    const covered = collected.files.get(rel)
    out.set(rel, { exec: lines.length, covered: covered ? lines.filter(([n]) => covered.has(n)).length : 0, loaded: covered !== undefined })
  }
  return out
}

function pct(covered: number, exec: number): string {
  return exec === 0 ? "-" : `${((covered / exec) * 100).toFixed(1)}%`
}

export function render(files: Map<string, FileResult>, depth: number, shallow: number): string {
  const areas = new Map<string, { files: number; loaded: number; exec: number; covered: number }>()
  for (const [rel, r] of files) {
    const name =
      rel
        .split("/")
        .slice(0, Math.min(depth, rel.split("/").length - 1))
        .join("/") || "."
    const a = areas.get(name) ?? { files: 0, loaded: 0, exec: 0, covered: 0 }
    a.files++
    a.loaded += r.loaded ? 1 : 0
    a.exec += r.exec
    a.covered += r.covered
    areas.set(name, a)
  }
  const lines = ["| 영역 | 파일 | 불러온 파일 | 실행 줄 | 덮인 줄 | 비율 |", "| --- | ---: | ---: | ---: | ---: | ---: |"]
  const total = { files: 0, loaded: 0, exec: 0, covered: 0 }
  for (const [name, a] of [...areas].sort(([x], [y]) => x.localeCompare(y))) {
    lines.push(`| ${name} | ${a.files} | ${a.loaded} | ${a.exec} | ${a.covered} | ${pct(a.covered, a.exec)} |`)
    total.files += a.files
    total.loaded += a.loaded
    total.exec += a.exec
    total.covered += a.covered
  }
  lines.push(`| 전체 | ${total.files} | ${total.loaded} | ${total.exec} | ${total.covered} | ${pct(total.covered, total.exec)} |`)
  const thin = [...files].filter(([, r]) => r.exec > 0 && (r.covered / r.exec) * 100 < shallow).sort(([x, a], [y, b]) => a.covered / a.exec - b.covered / b.exec || x.localeCompare(y))
  lines.push("", `얕은 파일(${shallow}% 미만) ${thin.length}개`, "", "| 파일 | 실행 줄 | 덮인 줄 | 비율 | 불러옴 |", "| --- | ---: | ---: | ---: | --- |")
  for (const [rel, r] of thin) lines.push(`| ${rel} | ${r.exec} | ${r.covered} | ${pct(r.covered, r.exec)} | ${r.loaded ? "예" : "아니오"} |`)
  return lines.join("\n")
}

function* readRecords(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) if (name.endsWith(".json")) yield readFileSync(join(dir, name), "utf8")
}

function readOrNull(abs: string): string | null {
  try {
    return readFileSync(abs, "utf8")
  } catch {
    return null
  }
}

function main(argv: string[]): number {
  const opts = parseArgs(argv)
  if (typeof opts === "string") {
    console.error(`${opts}\n${USAGE}`)
    return 2
  }
  if (!existsSync(opts.dir)) {
    console.error(`coverage 폴더가 없다: ${opts.dir}`)
    return 2
  }
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: opts.repo ?? process.cwd(), encoding: "utf8" })
  if (top.status !== 0) {
    console.error(`git 저장소가 아니다: ${opts.repo ?? process.cwd()}`)
    return 2
  }
  const root = top.stdout.trim()
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 })
    .stdout.split("\0")
    .filter(Boolean)
  const products = listed.filter((f) => isProduct(f) && (!opts.include || opts.include.test(f)))
  const source = (rel: string) => readOrNull(join(root, rel))
  const matcher = new PathMatcher(root, products, readOrNull)
  const collected = collect(readRecords(opts.dir), matcher, new Set(products), source)
  console.error(`기록 ${collected.records}개, 저장소 밖 복사본을 저장소 파일로 맞춘 스크립트 ${collected.mapped}개`)
  const files = results(products, collected, source)
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(Object.fromEntries(files), null, 1)}\n`)
  console.log(render(files, opts.depth, opts.shallow))
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
