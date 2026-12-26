// 인덱스에서 변경 조각, 내보내는 스킬 파일, 코드 파일을 읽어 커밋될 내용을 검사한다.
//   - 변경 조각은 scripts/release/skill_changes.ts 의 형식(항목 수, 항목 길이)을 본다.
//   - 변경 조각이 부르는 명령과 스크립트는 scripts/docs/command-refs.ts 로 본다. 규칙은 그 파일이 소유한다.
//     조각이 있을 때만 따로 띄우고, 커밋하는 저장소의 인덱스에 그 파일이 없으면 보지 않는다.
//   - 팀 저장소로 내보내는 스킬의 파일은 개인 도구 이름이 없는지 본다. 규칙은 scripts/team-export/neutral-wording.ts 가 소유하고
//     전체 테스트(exported-neutral-wording.spec.ts)와 같다. 목록은 인덱스에서 읽고, 인덱스에 목록 파일이 없는 저장소에서는 보지 않는다.
//   - TypeScript 는 Oxlint 로, 코드 파일의 형식은 Oxfmt 로 본다. 전역 도구가 지정 버전이 아니거나 없으면 CI 와 같은 `npx -y <도구>@<버전>` 으로 돌린다.
//     npx 도 없으면 설치 방법을 한 줄로 안내하고 통과한다. Oxfmt 는 스테이징된 내용에 포맷 설정(.oxfmtrc.json)이 있을 때만 본다.
//   - 빈 줄 규칙은 스테이징된 내용에 설정(.oxlintrc.layout.json)이 있을 때만 Oxlint 를 한 번 더 돌려 본다. 규칙을 가진 플러그인은
//     커밋하는 워크트리의 node_modules 에서 찾고, 없으면 훅이 있는 체크아웃의 것을 쓴다. 둘 다 없거나 검사를 실행하지 못하면
//     이유를 알리고 이 검사만 건너뛴다. CI 가 다시 본다.
//
// 종료 코드: 0 커밋한다, 1 검사에 걸리거나 스테이징된 내용을 읽지 못해 막는다
// 설치: node githooks/install.ts

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { checkFragment } from "../scripts/release/skill_changes.ts"
import { SKILL_ROOTS } from "../scripts/lib/skill_paths.ts"
import { EXPORT_LIST, exportedList, exportedRel, forbiddenPatterns, textViolations } from "../scripts/team-export/neutral-wording.ts"

const CHANGE_FRAGMENT = /(?:^|\/)[^/]+\/changes\/[^/]+\.md$/
const FORMAT_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const OXLINT_VERSION = "1.97.0"
const OXLINT_CONFIG = fileURLToPath(new URL("../.oxlintrc.json", import.meta.url))
const OXFMT_VERSION = "0.82.0"
const OXFMT_CONFIG = ".oxfmtrc.json"
const LAYOUT_CONFIG = ".oxlintrc.layout.json"
const LAYOUT_PLUGIN = "node_modules/@stylistic/eslint-plugin/package.json"
const REF_CHECKER = "scripts/docs/command-refs.ts"
// scripts/docs/command-refs.ts 의 VIOLATION 과 같은 값이다
const REF_VIOLATION = 3

function checkFragments(fragments: string[], run: typeof spawnSync): number {
  const problems: string[] = []
  for (const path of fragments) {
    const blob = run("git", ["show", `:${path}`], { encoding: "utf8" })
    if (blob.error || blob.status !== 0) {
      problems.push(`${path}: 스테이징된 내용을 읽지 못했다${blob.stderr?.trim() ? ` (${blob.stderr.trim()})` : ""}`)
      continue
    }
    problems.push(...checkFragment(basename(path), blob.stdout).map((problem) => `${path}: ${problem}`))
  }

  if (problems.length === 0) return 0
  process.stderr.write(`${problems.join("\n")}\n`)
  process.stderr.write("변경 조각 형식이 맞지 않아 커밋하지 않았다. 조각을 고쳐 스테이징한 뒤 다시 커밋한다.\n")
  return 1
}

// 검사기는 orch 의 명령 표까지 불러와 느리므로 조각이 있는 커밋에서만 띄운다. 커밋하는 저장소의 인덱스에 검사기가 없으면 보지 않는다.
// 위반(REF_VIOLATION)일 때만 막는다. 검사기를 실행하지 못한 것(작성 중인 문법 오류 등)은 알리고 넘어간다. CI 가 다시 본다
function checkFragmentRefs(fragments: string[], run: typeof spawnSync): number {
  if (fragments.length === 0) return 0
  const tracked = run("git", ["ls-files", "-z", "--", REF_CHECKER], { encoding: "utf8" })
  if (!tracked.error && tracked.status === 0 && !tracked.stdout) return 0
  const result = run(process.execPath, [REF_CHECKER, ...fragments], { encoding: "utf8" })
  if (result.status === 0) return 0
  if (result.status === REF_VIOLATION) {
    process.stderr.write(result.stderr)
    process.stderr.write("변경 조각의 명령 참조 검사에 걸려 커밋하지 않았다. 조각을 고쳐 스테이징한 뒤 다시 커밋한다.\n")
    return 1
  }
  // 오류로 죽었으면 오류 줄을, 검사기가 스스로 건너뛰었으면 그 한 줄을 이유로 쓴다
  const lines = (result.stderr ?? "").split("\n").filter(Boolean)
  const reason = result.error?.message ?? lines.find((line) => /^\w*Error\b/.test(line)) ?? (lines.length === 1 ? lines[0] : `종료 코드 ${result.status}`)
  process.stderr.write(`pre-commit: 변경 조각의 명령 참조를 검사하지 못했다. ${reason}\n`)
  return 0
}

type Probe = { error?: Error; status: number | null; stdout: string; stderr: string }
type Runner = { command: string; args: string[] }

type Tool = { command: string; name: string; version: string }
const OXLINT: Tool = { command: "oxlint", name: "Oxlint", version: OXLINT_VERSION }
const OXFMT: Tool = { command: "oxfmt", name: "Oxfmt", version: OXFMT_VERSION }

// 전역 도구의 `--version` 결과로 실행할 명령을 고른다. 지정 버전이면 전역을, 없거나 다른 버전이면 CI 와 같은 고정 버전 npx 를 쓴다
function pinnedRunner(tool: Tool, probe: Probe): Runner | { error: string } {
  const missing = (probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
  if (missing || (probe.status === 0 && probe.stdout.trim() !== `Version: ${tool.version}`)) return { command: "npx", args: ["-y", `${tool.command}@${tool.version}`] }
  if (probe.error || probe.status !== 0) return { error: `pre-commit: ${tool.name} 실행에 실패했다. ${probe.error?.message ?? probe.stderr.trim()}` }
  return { command: tool.command, args: [] }
}

export function oxlintRunner(probe: Probe): Runner | { error: string } {
  return pinnedRunner(OXLINT, probe)
}

export function oxfmtRunner(probe: Probe): Runner | { error: string } {
  return pinnedRunner(OXFMT, probe)
}

// 고른 명령으로 도구를 돌린다. npx 도 없으면 설치 방법을 한 줄로 안내하고 통과한다. 반환은 막을지 여부다
function runPinned(tool: Tool, runner: Runner, args: string[], cwd: string, run: typeof spawnSync): boolean {
  const result = run(runner.command, [...runner.args, ...args], { cwd, stdio: "inherit" })
  if (runner.command === "npx" && (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    process.stderr.write(`pre-commit: ${tool.name} ${tool.version} 설치 방법 npm install -g ${tool.command}@${tool.version}\n`)
    return false
  }
  if (result.error) process.stderr.write(`pre-commit: ${tool.name} 실행에 실패했다. ${result.error.message}\n`)
  return result.status !== 0
}

type Diagnostic = { message: string; code?: string; filename: string; labels?: { span: { line: number; column: number } }[] }

// `--format json` 출력의 진단. 플러그인이나 설정을 읽지 못하면 Oxlint 는 JSON 대신 글을 내므로 null 이다
function diagnostics(stdout: string): Diagnostic[] | null {
  try {
    const list = JSON.parse(stdout).diagnostics
    return Array.isArray(list) ? list : null
  } catch {
    return null
  }
}

const shellQuote = (path: string): string => (/^[\w./@+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`)

// 임시 사본(snapshot)에서 빈 줄 규칙을 검사한다. pluginRoots 는 플러그인을 찾을 체크아웃이고 앞의 것이 커밋하는 워크트리다.
// 규칙 위반에는 규칙 이름(code)이 붙는다. 위반이 있을 때만 막고, 검사를 실행하지 못한 것은 알리고 넘어간다. 반환은 막을지 여부다
function checkLayout(runner: Runner | { error: string }, files: string[], snapshot: string, pluginRoots: string[], run: typeof spawnSync): boolean {
  const skip = (reason: string): boolean => {
    process.stderr.write(`pre-commit: 빈 줄 규칙을 검사하지 못해 건너뛴다. ${reason}\n`)
    return false
  }
  const root = pluginRoots.find((dir) => existsSync(join(dir, LAYOUT_PLUGIN)))
  if (root === undefined) return skip("플러그인이 없다. npm ci --ignore-scripts 로 설치한다")
  if ("error" in runner) return skip(runner.error.replace(/^pre-commit: /, ""))
  // 강제로 스테이징한 node_modules/ 의 파일이 사본에 있으면 플러그인 폴더를 링크로 걸 자리가 없다
  if (existsSync(join(snapshot, "node_modules"))) return skip("스테이징한 파일에 node_modules/ 의 파일이 있다")
  // Oxlint 는 플러그인을 설정 파일이 있는 폴더부터 찾는다
  symlinkSync(join(root, "node_modules"), join(snapshot, "node_modules"), "dir")
  const args = ["--config", LAYOUT_CONFIG, "--format", "json", "--deny-warnings", "--no-error-on-unmatched-pattern", "--", ...files]
  const result = run(runner.command, [...runner.args, ...args], { cwd: snapshot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (result.error) return skip(result.error.message)
  if (result.status === 0) return false

  const found = diagnostics(result.stdout)
  const broken = [...new Set((found ?? []).filter((one) => one.code).map((one) => one.filename))]
  if (found === null || broken.length === 0) {
    const output = found?.length ? found.map((one) => `${one.filename}: ${one.message}`).join("\n") : `${result.stdout}${result.stderr}`
    return skip(`Oxlint 종료 코드 ${result.status}. 플러그인을 읽지 못했으면 npm ci --ignore-scripts 로 다시 설치한다\n${output.trim()}`)
  }
  for (const { filename, labels, message, code } of found) {
    const at = labels?.[0]?.span
    process.stderr.write(`${filename}${at ? `:${at.line}:${at.column}` : ""}: ${message}${code ? ` ${code}` : ""}\n`)
  }
  // 플러그인이 다른 체크아웃에만 있으면 고치는 명령도 이 워크트리에서 플러그인을 찾지 못한다
  const install = root === pluginRoots[0] ? "" : "npm ci --ignore-scripts && "
  // `-` 로 시작하는 이름은 옵션으로 읽히므로 `./` 를 붙인다
  const paths = broken.map((path) => shellQuote(path.startsWith("-") ? `./${path}` : path))
  const fix = `${install}npx -y oxlint@${OXLINT_VERSION} -c ${LAYOUT_CONFIG} --fix ${paths.join(" ")}`
  process.stderr.write(`빈 줄 규칙에 걸려 커밋하지 않았다. 저장소 루트에서 고쳐 스테이징한 뒤 다시 커밋한다: ${fix}\n`)
  return true
}

// 스테이징한 내보내는 스킬 파일의 개인 도구 이름. read 는 스테이징된 내용이고 읽지 못하면 null 이다.
// 내보내기 목록도 스테이징된 내용으로 읽어 커밋될 목록을 기준으로 본다.
// 스킬 폴더 밖의 파일만 스테이징했거나 인덱스에 내보내기 목록 파일이 없는 저장소면 보지 않는다
export function neutralFindings(root: string, staged: string[], read: (path: string) => Buffer | null): { findings: string[]; unreadable: string[]; skipped?: string } {
  const candidates = staged.filter((path) => SKILL_ROOTS.some((r) => path.startsWith(`${r}/`)))
  if (candidates.length === 0) return { findings: [], unreadable: [] }
  const listText = read(EXPORT_LIST)
  if (listText === null) return { findings: [], unreadable: [] }
  let list: { shared: string[]; folders: string[] }
  try {
    list = exportedList(root, listText.toString("utf8"))
  } catch (e) {
    return { findings: [], unreadable: [], skipped: (e as Error).message }
  }
  const patterns = forbiddenPatterns(root, list.shared)
  const findings: string[] = []
  const unreadable: string[] = []
  for (const path of candidates) {
    if (exportedRel(path, list.folders) === null) continue
    const blob = read(path)
    if (blob === null) unreadable.push(path)
    else findings.push(...textViolations(path, blob, patterns))
  }
  return { findings, unreadable }
}

function checkNeutral(staged: string[], run: typeof spawnSync): number {
  const read = (path: string): Buffer | null => {
    const blob = run("git", ["show", `:${path}`], { maxBuffer: 64 * 1024 * 1024 })
    return blob.error || blob.status !== 0 ? null : blob.stdout
  }
  const { findings, unreadable, skipped } = neutralFindings(process.cwd(), staged, read)
  if (skipped) process.stderr.write(`pre-commit: 내보내는 스킬의 개인 도구 이름을 검사하지 못했다. ${skipped}\n`)
  for (const path of unreadable) process.stderr.write(`pre-commit: ${path}의 스테이징된 내용을 읽지 못했다.\n`)
  if (findings.length > 0) {
    process.stderr.write(`${findings.join("\n")}\n`)
    process.stderr.write("팀 저장소로 내보내는 스킬 파일에 이 저장소의 개인 도구 이름이 있어 커밋하지 않았다. 일반 이름으로 고쳐 스테이징한 뒤 다시 커밋한다.\n")
  }
  return findings.length > 0 || unreadable.length > 0 ? 1 : 0
}

function checkSources(files: string[], pluginRoots: string[], run: typeof spawnSync): number {
  if (files.length === 0) return 0
  // 훅을 공유하는 워크트리에서는 커밋할 브랜치의 설정을 쓴다.
  const config = run("git", ["ls-files", "-z", "--", OXFMT_CONFIG, LAYOUT_CONFIG], { encoding: "utf8" })
  if (config.error || config.status !== 0) {
    process.stderr.write(`pre-commit: 포맷과 빈 줄 규칙의 설정을 확인하지 못했다. ${config.error?.message ?? config.stderr.trim()}\n`)
    return 1
  }
  const configs = config.stdout.split("\0").filter(Boolean)
  const layout = configs.includes(LAYOUT_CONFIG)
  const typescript = files.filter((file) => file.endsWith(".ts"))
  const oxlint = typescript.length || layout ? oxlintRunner(run("oxlint", ["--version"], { encoding: "utf8" })) : null
  // 빈 줄 규칙에만 Oxlint 가 필요한 커밋은 Oxlint 가 고장 나도 막지 않는다
  const lint = typescript.length ? oxlint : null
  if (lint && "error" in lint) {
    process.stderr.write(`${lint.error}\n`)
    return 1
  }
  const format = configs.includes(OXFMT_CONFIG) ? oxfmtRunner(run("oxfmt", ["--version"], { encoding: "utf8" })) : null
  if (format && "error" in format) {
    process.stderr.write(`${format.error}\n`)
    return 1
  }
  if (!oxlint && !format) return 0

  const snapshot = mkdtempSync(join(tmpdir(), "pre-commit-code-"))
  try {
    const snapshotFiles = configs.length ? [...configs, ...files] : typescript
    for (const file of snapshotFiles) {
      const blob = run("git", ["show", `:${file}`], { maxBuffer: 64 * 1024 * 1024 })
      if (blob.error || blob.status !== 0) {
        process.stderr.write(`pre-commit: ${file}의 스테이징된 내용을 읽지 못했다. ${blob.error?.message ?? blob.stderr.toString().trim()}\n`)
        return 1
      }
      const copy = join(snapshot, file)
      mkdirSync(dirname(copy), { recursive: true })
      writeFileSync(copy, blob.stdout)
    }
    if (lint && runPinned(OXLINT, lint, ["--config", OXLINT_CONFIG, "--deny-warnings", "--", ...typescript], snapshot, run)) return 1
    const paths = files.map((file) => `./${file}`)
    if (format && runPinned(OXFMT, format, ["--config", OXFMT_CONFIG, "--check", "--no-error-on-unmatched-pattern", "--", ...paths], snapshot, run)) return 1
    if (oxlint && layout && checkLayout(oxlint, files, snapshot, pluginRoots, run)) return 1
    return 0
  } finally {
    rmSync(snapshot, { recursive: true, force: true })
  }
}

// 빈 줄 규칙의 플러그인을 찾을 체크아웃. git 은 훅을 커밋하는 워크트리의 최상위에서 부르고, 이 파일은 훅이 있는 체크아웃에 있다
export function layoutPluginRoots(): string[] {
  return [process.cwd(), join(import.meta.dirname, "..")]
}

export function main(_argv: string[] = [], run: typeof spawnSync = spawnSync, pluginRoots: string[] = layoutPluginRoots()): number {
  // --no-renames 와 -z 를 함께 써서 변경마다 메타데이터와 경로를 하나씩 받는다.
  const staged = run("git", ["diff", "--cached", "--raw", "--no-renames", "--diff-filter=AMT", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (staged.error || staged.status !== 0) {
    process.stderr.write(`pre-commit: 스테이징된 파일을 읽지 못했다. ${staged.stderr?.trim() || (staged.error?.message ?? "")}\n`)
    return 1
  }

  const entries = staged.stdout.split("\0")
  const fragments: string[] = []
  const sources: string[] = []
  const files: string[] = []
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [metadata, file] = [entries[i], entries[i + 1]]
    if (CHANGE_FRAGMENT.test(file)) fragments.push(file)
    // 심볼릭 링크의 blob 에는 코드 대신 링크 대상 경로가 들어 있다.
    if (!/^:\d{6} 100(?:644|755) /.test(metadata)) continue
    files.push(file)
    if (FORMAT_SOURCE.test(file)) sources.push(file)
  }
  return checkFragments(fragments, run) || checkFragmentRefs(fragments, run) || checkNeutral(files, run) || checkSources(sources, pluginRoots, run)
}
