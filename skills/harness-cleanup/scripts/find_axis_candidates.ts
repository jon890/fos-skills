#!/usr/bin/env node
// 개인 지침 문장 가운데 설정, 훅, 스킬이 맡을 후보를 낸다.
//
// 사용법:
//     find_axis_candidates.ts --rules FILE [--rules FILE...] --settings FILE [--settings FILE...] [--skills DIR] [--git-hooks DIR]
//
// --rules 는 감사할 지침 파일이다. --settings 는 settings.json 이다. 같은 옵션을 거듭 주면 파일을 더 읽는다.
// --skills 는 스킬 루트, --git-hooks 는 git 훅 디렉터리다. 둘 다 경로를 인자로 받는다. 사용자 홈은 기본값으로 읽지 않는다.
//
// 보는 설정 키는 autoMemoryEnabled, language, env, permissions 다.
// 훅은 settings.json 의 PreToolUse 와 git 훅 이름이다.
// git 이 부르는 이름의 훅에 실행 권한이 없으면 보류로 낸다. `commit-msg.ts` 처럼 확장자가 붙은 파일은 설치 전의 원본이라 권한을 보지 않는다.
// 문자열 값은 출력하지 않는다. 훅 명령은 파일 이름만 낸다. 값과 명령 경로는 비밀이거나 그 머신에만 있는 경로일 수 있다.
//
// 종료 코드:
//     0  후보가 없다
//     1  후보가 있다. 훅은 이름만 봤으므로 근거를 읽고 같은 규칙인지 확인한다
//     2  사용법 오류, 파일 없음, JSON 이 아님
//

import { isExecutable, readTextReplace, isMain, write } from "./io.ts"
import { blankCode } from "../../../modules/kit/code-fence.ts"
import { type Spec, parseCli, UsageError } from "../../../modules/kit/cli.ts"
import { escapeRegExp, isDir, isFile, pjoin, walk } from "./pylike.ts"

const USAGE = `개인 지침 문장 가운데 설정, 훅, 스킬이 맡을 후보를 낸다.

사용법:
    find_axis_candidates.ts --rules FILE [--rules FILE...] --settings FILE [--settings FILE...] [--skills DIR] [--git-hooks DIR]

--rules 는 감사할 지침 파일이다. --settings 는 settings.json 이다. 같은 옵션을 거듭 주면 파일을 더 읽는다.
--skills 는 스킬 루트, --git-hooks 는 git 훅 디렉터리다. 둘 다 경로를 인자로 받는다. 사용자 홈은 기본값으로 읽지 않는다.

보는 설정 키는 autoMemoryEnabled, language, env, permissions 다.
훅은 settings.json 의 PreToolUse 와 git 훅 이름이다.
git 이 부르는 이름의 훅에 실행 권한이 없으면 보류로 낸다. \`commit-msg.ts\` 처럼 확장자가 붙은 파일은 설치 전의 원본이라 권한을 보지 않는다.
문자열 값은 출력하지 않는다. 훅 명령은 파일 이름만 낸다. 값과 명령 경로는 비밀이거나 그 머신에만 있는 경로일 수 있다.

종료 코드:
    0  후보가 없다
    1  후보가 있다. 훅은 이름만 봤으므로 근거를 읽고 같은 규칙인지 확인한다
    2  사용법 오류, 파일 없음, JSON 이 아님
`

const SPEC: Spec = {
  options: [
    { name: "rules", value: true, required: true, append: true },
    { name: "settings", value: true, required: true, append: true },
    { name: "skills", value: true },
    { name: "git-hooks", value: true },
  ],
  positionals: [],
}

type Axis = "도구 대체" | "스킬 소유"
type Verdict = "제거" | "추가" | "보류"

type Candidate = {
  file: string
  line: number
  axis: Axis
  verdict: Verdict
  action: string
  evidence: string
  grade: "도구 대체" | "실측" | "추정"
}

type SettingsFile = { path: string; raw: string; data: Record<string, unknown> }
type HookHit = { path: string; line: number; event: string; matcher: string; base: string }
// runs 가 false 면 git 이 부르는 이름인데 실행 권한이 없어 돌지 않는다
type GitHook = { name: string; file: string; runs: boolean }
type Para = { lines: { n: number; text: string }[] }
type SkillTopic = { id: string; when: RegExp[]; skill: string; same: RegExp[] }
type HookTopic = { id: string; when: RegExp[]; event: string; enforcedBy: RegExp[] }
type GitTopic = { id: string; when: RegExp[]; hooks: string[] }

// 개인 지침에서 반복해서 나온 동작만 둔다. 구가 맞는다고 같은 규칙은 아니다. 근거 줄을 읽고 확인한다.
const SKILL_TOPICS: SkillTopic[] = [
  { id: "browser-login", when: [/브라우저/, /로그인/], skill: "browser", same: [/브라우저/, /로그인/] },
  { id: "report-format", when: [/보고서/, /형식/], skill: "report", same: [/보고서/, /형식/] },
  { id: "orch-address", when: [/orch/i, /호칭/], skill: "orch", same: [/호칭/] },
  { id: "dooray-body", when: [/두레이|dooray/i, /본문/, /수정|고친|고치/], skill: "dooray-task", same: [/본문/, /수정|고친|고치/] },
  { id: "instance-split", when: [/인스턴스/, /분배|나눠|배분/], skill: "orch", same: [/인스턴스/, /분배|나눠|배분/] },
  { id: "approval-card", when: [/승인 카드/], skill: "dooray-inbox", same: [/승인 카드/] },
]

const HOOK_TOPICS: HookTopic[] = [
  { id: "secret-file", when: [/비밀값|비밀\s*파일/], event: "PreToolUse", enforcedBy: [/secret/i, /비밀/, /credential/i] },
  { id: "sync-script", when: [/sync|동기화/i, /스크립트/], event: "PreToolUse", enforcedBy: [/sync/i, /동기화/] },
]

const GIT_TOPICS: GitTopic[] = [
  { id: "commit-msg", when: [/커밋 메시지/, /금지|검사|막|훅/], hooks: ["commit-msg"] },
  { id: "pre-commit", when: [/pre-commit|커밋 전 검사/], hooks: ["pre-commit"] },
]

const GIT_HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "post-receive",
  "post-update",
  "push-to-checkout",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "pre-auto-gc",
]

const PROHIBITION = /금지|읽지|쓰지\s*않|출력하지|막는다|허용하지|두지\s*않|(?:실행|수정|편집)하지\s*(?:않|마)|(?:고치|돌리)지\s*(?:않|마)/
const ENV_SET = /넣는다|넣어라|넣으라|둔다|두어라|설정한다|만든다|지정한다/
const ENV_BLOCK = /출력하지|쓰지\s*않|넣지\s*않|사용하지|금지|노출하지|찍지\s*않|남기지\s*않/
// 끄라는 말과 켜라는 말을 나눈다. 사용하지 와 비활성화 는 켜라는 말이 아니다. 저장만으로는 방향을 정하지 않는다.
const MEMORY_OFF = /쓰지\s*않|사용하지\s*않|끄라고|끈다|꺼\s*둔|비활성|금지/
const MEMORY_ON = /사용해|사용한다|사용하라|켜라고|켠다|켜\s*둔|(?<!비)활성화(?!하지)/
const ENV_WORD = /환경\s*변수|환경변수/
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s/
// 환경 변수에 넣을 값으로 적은 글자. `0 으로`, `true 를`, `값은 1` 꼴이다
const VALUE = /값은\s*[`"']?([A-Za-z0-9_./:@~-]*[A-Za-z0-9])(?![A-Za-z0-9])(?![`"']?\s*[가이]\s)|([A-Za-z0-9_./:@~-]*[A-Za-z0-9])[`"']?\s*(?:을|를|으로|로)(?![가-힣])/g
// 설정 파일 이름과 그 안의 `env` 는 값이 아니다
const NOT_VALUE = /^(?:env|settings|.*\.(?:json|toml|ya?ml|md|sh))$/i
// 동작마다 `지 않는다` 앞에 오는 말
const BANNED: Record<string, string> = { Read: "읽", Edit: "(?:수정하|편집하|고치|쓰|덮어쓰)", Bash: "(?:실행하|돌리)" }
// 문장을 끝내는 금지형. `않으면`, `않고` 처럼 이어지는 꼴은 그 이름을 금지하는지 알 수 없다
const BAN_END = "지\\s*(?:않는다|않습니다|않아요|않음|않도록 한다|마라|마세요|마십시오|말 것|말아라|말아야 한다)[.!:]?\\s*"
// 금지한 동작의 낱말. 한 문장에 다른 동작이 함께 있으면 금지 항목 하나로 막지 못한다
const ACTIONS: Record<string, RegExp> = {
  Read: /읽/,
  Edit: /고치|고친|수정|편집|쓰지|쓰거나|덮어/,
  Bash: /실행|돌리/,
  기타: /커밋|출력|푸시|공유|전송|노출|남기|복사|삭제|지우|만들/,
}
const TOKEN = /[A-Za-z0-9_.-]{6,}/g

function asObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  return null
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function strings(value: unknown): string[] {
  return asList(value).filter((item): item is string => typeof item === "string")
}

function lineOf(raw: string, key: string, from = 0, to = raw.length): number {
  const match = new RegExp(`"${escapeRegExp(key)}"\\s*:`).exec(raw.slice(from, to))
  if (!match) return 0
  return raw.slice(0, from + match.index).split("\n").length
}

// 키 값의 `{...}` 범위. 여는 중괄호는 키와 같은 줄에 있을 수 있다. 문자열 안의 중괄호는 보지 않는다.
function objectRange(raw: string, key: string): { line: number; from: number; to: number } | null {
  const match = new RegExp(`"${escapeRegExp(key)}"\\s*:`).exec(raw)
  if (!match) return null
  const line = raw.slice(0, match.index).split("\n").length
  let brace = match.index + match[0].length
  while (brace < raw.length && /\s/.test(raw[brace])) brace++
  if (raw[brace] !== "{") return null
  let depth = 0
  let quote = false
  let escape = false
  for (let i = brace; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') quote = false
      continue
    }
    if (ch === '"') quote = true
    else if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return { line, from: brace, to: i + 1 }
    }
  }
  return null
}

function paragraphs(text: string): Para[] {
  const raw = blankCode(text.split("\n"))
  const found: Para[] = []
  let current: Para = { lines: [] }
  // 지금 항목의 들여쓰기. 목록이 아니면 null 이다
  let depth: number | null = null
  // 목록에 바로 이어지는 앞 줄. `다음 파일은 읽지 않는다:` 처럼 모든 항목에 걸린다
  let intro: Para["lines"] = []
  const flush = () => {
    if (current.lines.length) found.push(current)
    current = { lines: [] }
  }
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i]
    if (line.trim() === "") {
      flush()
      depth = null
      continue
    }
    // 같은 깊이의 다음 항목은 다른 문장이다. 더 들여쓴 항목은 윗항목을 잇는다
    const item = LIST_ITEM.exec(line)
    if (item && (depth === null || item[1].length <= depth)) {
      if (depth === null) intro = current.lines
      else flush()
      current = { lines: [...intro] }
      depth = item[1].length
    }
    current.lines.push({ n: i + 1, text: line })
  }
  flush()
  return found
}

function paraText(para: Para): string {
  return para.lines.map((line) => line.text).join("\n")
}

// 패턴이 모두 맞는 줄 중 마지막 패턴의 줄. 한 문단에 흩어져 있어도 한 후보로 본다.
function matchLine(para: Para, patterns: RegExp[]): number | null {
  const hits: (number | undefined)[] = patterns.map(() => undefined)
  for (const line of para.lines) {
    patterns.forEach((pattern, index) => {
      if (hits[index] === undefined && pattern.test(line.text)) hits[index] = line.n
    })
  }
  if (hits.some((hit) => hit === undefined)) return null
  return hits[hits.length - 1] ?? null
}

function commandBase(command: string): string {
  const token = command.split(/\s+/).find((part) => /\.(?:ts|js|mjs|py|sh)['"]?$/.test(part)) ?? command.split(/\s+/)[0] ?? ""
  const cleaned = token.replace(/^['"]|['"]$/g, "")
  const parts = cleaned.split(/[/\\]/)
  return parts[parts.length - 1] || cleaned
}

function commandLine(raw: string, command: string): number {
  const escaped = JSON.stringify(command).slice(1, -1)
  const at = raw.indexOf(escaped)
  if (at < 0) return 0
  return raw.slice(0, at).split("\n").length
}

function loadSettings(path: string): SettingsFile | string {
  if (!isFile(path)) return `파일이 없다: ${path}`
  const raw = readTextReplace(path).replace(/^\uFEFF/, "")
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return `JSON 이 아니다: ${path}`
  }
  const obj = asObject(data)
  if (!obj) return `JSON 객체가 아니다: ${path}`
  return { path, raw, data: obj }
}

function loadRules(path: string): { path: string; text: string } | string {
  if (!isFile(path)) return `파일이 없다: ${path}`
  return { path, text: readTextReplace(path) }
}

function boolAt(files: SettingsFile[], key: string): { path: string; line: number; value: boolean } | null {
  for (const file of files) {
    if (typeof file.data[key] !== "boolean") continue
    const line = lineOf(file.raw, key)
    if (line) return { path: file.path, line, value: file.data[key] as boolean }
  }
  return null
}

function languageKorean(value: string): boolean {
  const folded = value.trim().toLowerCase().split("_").join("-")
  return value.includes("한국어") || folded === "ko" || folded === "ko-kr" || folded === "korean"
}

function stringAt(files: SettingsFile[], key: string): { path: string; line: number; present: boolean } | null {
  for (const file of files) {
    const value = file.data[key]
    if (typeof value !== "string") continue
    const line = lineOf(file.raw, key)
    if (line) return { path: file.path, line, present: value.trim() !== "" }
  }
  return null
}

function envKeys(file: SettingsFile): { name: string; line: number }[] {
  const env = asObject(file.data.env)
  const range = objectRange(file.raw, "env")
  if (!env || !range) return []
  return Object.keys(env)
    .sort()
    .map((name) => ({ name, line: lineOf(file.raw, name, range.from, range.to) }))
    .filter((item) => item.line > 0)
}

function permissionEntries(file: SettingsFile): { path: string; entry: string; line: number; kind: "allow" | "deny" }[] {
  const permissions = asObject(file.data.permissions)
  const range = objectRange(file.raw, "permissions")
  if (!permissions || !range) return []
  const found: { path: string; entry: string; line: number; kind: "allow" | "deny" }[] = []
  for (const kind of ["allow", "deny"] as const) {
    const line = lineOf(file.raw, kind, range.from, range.to) || range.line
    for (const entry of strings(permissions[kind])) found.push({ path: file.path, entry, line, kind })
  }
  return found
}

function hooksOf(file: SettingsFile): HookHit[] {
  const hooks = asObject(file.data.hooks)
  if (!hooks) return []
  const found: HookHit[] = []
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of asList(groups)) {
      const obj = asObject(group)
      if (!obj) continue
      const matcher = typeof obj.matcher === "string" ? obj.matcher : ""
      for (const hook of asList(obj.hooks)) {
        const command = asObject(hook)?.command
        if (typeof command !== "string" || !command) continue
        found.push({ path: file.path, line: commandLine(file.raw, command), event, matcher, base: commandBase(command) })
      }
    }
  }
  return found.filter((hook) => hook.line > 0)
}

function gitHooks(dir: string): GitHook[] | string {
  if (!isDir(dir)) return `디렉터리가 아니다: ${dir}`
  const found: GitHook[] = []
  for (const name of GIT_HOOK_NAMES) {
    for (const suffix of ["", ".ts", ".sh", ".js"]) {
      const file = pjoin(dir, `${name}${suffix}`)
      if (isFile(file)) {
        found.push({ name, file, runs: suffix !== "" || isExecutable(file) })
        break
      }
    }
  }
  return found
}

function skillDocs(root: string, skill: string): string[] {
  const dir = pjoin(root, skill)
  if (!isDir(dir)) return []
  const files: string[] = []
  for (const name of ["SKILL.md", "README.md"]) {
    const file = pjoin(dir, name)
    if (isFile(file)) files.push(file)
  }
  const refs = pjoin(dir, "references")
  if (!isDir(refs)) return files
  for (const step of walk(refs)) {
    for (const name of step.filenames) if (name.endsWith(".md")) files.push(pjoin(step.current, name))
  }
  return files
}

function findSame(files: string[], patterns: RegExp[]): { file: string; line: number } | null {
  const hits: ({ file: string; line: number } | undefined)[] = patterns.map(() => undefined)
  for (const file of files) {
    const lines = readTextReplace(file).split("\n")
    for (let i = 0; i < lines.length; i++) {
      patterns.forEach((pattern, index) => {
        if (!hits[index] && pattern.test(lines[i])) hits[index] = { file, line: i + 1 }
      })
    }
  }
  if (hits.some((hit) => !hit)) return null
  return hits[hits.length - 1] ?? null
}

function envNames(text: string): string[] {
  if (!ENV_WORD.test(text)) return []
  const names = new Set<string>()
  for (const match of text.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)) names.add(match[1])
  for (const match of text.matchAll(/환경\s*변수\s+([A-Z][A-Z0-9_]{2,})/g)) names.add(match[1])
  return [...names]
}

// 문장이 그 변수에 정한 값. 변수 이름 뒤에서 다음 변수나 문장 끝까지를 먼저 보고, 없으면 글 전체에서 찾는다.
// 값을 이름보다 먼저 적은 글은 짝을 알 수 없어 글에 나온 값을 모두 낸다
function statedValues(text: string, name: string, names: string[]): string[] {
  const values = (part: string) => [...part.matchAll(VALUE)].map((match) => match[1] ?? match[2]).filter((value) => !names.includes(value) && !NOT_VALUE.test(value))
  const at = (part: string, other: string) => part.search(new RegExp(`\`?(?<![A-Za-z0-9_])${escapeRegExp(other)}(?![A-Za-z0-9_])`))
  const first = Math.min(...names.map((other) => at(text, other)).filter((index) => index >= 0))
  if (values(text.slice(0, first)).length) return values(text)
  const after = text.slice(at(text, name)).replace(/^`?/, "").slice(name.length)
  const ends = [after.search(/[.!?](?:\s|$)/), ...names.filter((other) => other !== name).map((other) => at(after, other))].filter((index) => index >= 0)
  const segment = after.slice(0, Math.min(after.length, ...ends))
  const own = [...values(segment), ...[...segment.matchAll(/`([^`\s]+)`/g)].map((match) => match[1]).filter((value) => !NOT_VALUE.test(value))]
  return own.length ? own : values(text)
}

function hookEvidence(hook: HookHit): string {
  const matcher = hook.matcher ? ` ${hook.matcher}` : ""
  return `${hook.path}:${hook.line} 훅 ${hook.event}${matcher} ${hook.base}`
}

const gitHookEvidence = (hook: GitHook): string => `${hook.file}:1 훅 ${hook.name}${hook.runs ? "" : " (실행 권한 없음)"}`

function inventory(files: SettingsFile[], hooks: HookHit[], git: GitHook[] | null): string[] {
  const lines = ["설정 키:"]
  const memory = boolAt(files, "autoMemoryEnabled")
  lines.push(memory ? `${memory.path}:${memory.line} autoMemoryEnabled=${memory.value}` : `${files[0].path} autoMemoryEnabled 없음`)
  const language = stringAt(files, "language")
  lines.push(language ? `${language.path}:${language.line} language ${language.present ? "있음" : "비어 있음"}` : `${files[0].path} language 없음`)
  const envLines: string[] = []
  for (const file of files) for (const item of envKeys(file)) envLines.push(`${file.path}:${item.line} env.${item.name} 있음`)
  lines.push(...(envLines.length ? envLines : [`${files[0].path} env 없음`]))
  const permLines: string[] = []
  for (const file of files) {
    const permissions = asObject(file.data.permissions)
    const range = objectRange(file.raw, "permissions")
    if (!permissions || !range) continue
    const before = permLines.length
    for (const kind of ["allow", "deny"] as const) {
      const count = strings(permissions[kind]).length
      const line = lineOf(file.raw, kind, range.from, range.to) || range.line
      if (count) permLines.push(`${file.path}:${line} permissions.${kind} ${count}건`)
    }
    if (permLines.length === before) permLines.push(`${file.path}:${range.line} permissions 있음`)
  }
  lines.push(...(permLines.length ? permLines : [`${files[0].path} permissions 없음`]))
  lines.push("훅:")
  lines.push(...(hooks.length ? hooks.map(hookEvidence) : ["없음"]))
  lines.push("git 훅:")
  if (!git) lines.push("디렉터리를 주지 않음")
  else lines.push(...(git.length ? git.map(gitHookEvidence) : ["없음"]))
  return lines
}

function candidatesOf(rules: { path: string; text: string }[], files: SettingsFile[], hooks: HookHit[], git: GitHook[] | null, skills: string | undefined): Candidate[] {
  const found: Candidate[] = []
  const entries = files.flatMap(permissionEntries)
  for (const rule of rules) {
    for (const para of paragraphs(rule.text)) {
      const text = paraText(para)
      const memoryLine = matchLine(para, [/자동\s*메모리|autoMemory/i])
      if (memoryLine) {
        const memory = boolAt(files, "autoMemoryEnabled")
        const evidence = memory ? `${memory.path}:${memory.line} 키 autoMemoryEnabled` : `${files[0].path} 키 autoMemoryEnabled 없음`
        const disable = MEMORY_OFF.test(text)
        const enable = MEMORY_ON.test(text)
        const pushMemory = (verdict: Verdict, action: string, grade: Candidate["grade"]) => {
          found.push({ file: rule.path, line: memoryLine, axis: "도구 대체", verdict, action, evidence, grade })
        }
        if (disable === enable) pushMemory("보류", "끄거나 켜라는 문장인지 확인한다", "추정")
        else if (disable) {
          const off = memory?.value === false
          pushMemory(off ? "제거" : "추가", off ? "문장을 지운다. 설정이 이미 끈다" : memory ? "autoMemoryEnabled 를 false 로 둔다" : "autoMemoryEnabled 를 false 로 만든다", "도구 대체")
        } else {
          const on = memory?.value === true
          pushMemory(on ? "제거" : "추가", on ? "문장을 지운다. 설정이 이미 켠다" : memory ? "autoMemoryEnabled 를 true 로 둔다" : "autoMemoryEnabled 를 true 로 만든다", "도구 대체")
        }
      }
      const languageLine = matchLine(para, [/응답/, /한국어/])
      if (languageLine) {
        let language: { path: string; line: number; value: string } | null = null
        for (const file of files) {
          const value = file.data.language
          if (typeof value !== "string") continue
          const line = lineOf(file.raw, "language")
          if (line) {
            language = { path: file.path, line, value }
            break
          }
        }
        const evidence = language ? `${language.path}:${language.line} 키 language` : `${files[0].path} 키 language 없음`
        const present = language !== null && language.value.trim() !== ""
        const matches = language !== null && languageKorean(language.value)
        const action = matches ? "문장을 지운다. language 가 응답 언어를 정한다" : present ? "language 키를 한국어로 둔다" : language ? "language 키에 값을 둔다" : "language 키를 만든다"
        found.push({
          file: rule.path,
          line: languageLine,
          axis: "도구 대체",
          verdict: matches ? "제거" : "추가",
          action,
          evidence,
          grade: "도구 대체",
        })
      }
      for (const name of envNames(text)) {
        let hit: { path: string; line: number; value: unknown } | null = null
        for (const file of files) {
          const item = envKeys(file).find((key) => key.name === name)
          if (item) hit = { path: file.path, line: item.line, value: asObject(file.data.env)?.[name] }
        }
        const line = para.lines.find((item) => item.text.includes(name))?.n ?? para.lines[0].n
        const evidence = hit ? `${hit.path}:${hit.line} 키 env.${name}` : `${files[0].path} 키 env.${name} 없음`
        const asks = ENV_SET.test(text) && !ENV_BLOCK.test(text)
        const wanted = statedValues(text, name, envNames(text))
        const differs = asks && hit !== null && wanted.some((value) => value !== String(hit?.value))
        found.push({
          file: rule.path,
          line,
          axis: "도구 대체",
          verdict: asks && !differs ? (hit ? "제거" : "추가") : "보류",
          action: differs ? `env.${name} 키의 값이 문장과 같은지 확인한다` : asks ? (hit ? `문장을 지운다. env.${name} 키가 있다` : `env.${name} 키를 만든다`) : "env 키는 이 문장을 대신하지 않는다",
          evidence,
          grade: asks && !differs ? "도구 대체" : "추정",
        })
      }
      if (PROHIBITION.test(text)) {
        const overlaps = (item: { entry: string }) => permissionTokens(item.entry).some((token) => text.includes(token))
        const denies = entries.filter((item) => item.kind === "deny").map((item) => item.entry)
        const covered = coveredTargets(text, denies)
        const covers = (item: { entry: string }) => covered.some((target) => blocksTarget(item.entry, target))
        // 짧은 이름(`.env`)은 permissionTokens 가 보지 않는다. 대상 가운데 하나라도 막으면 겹친 것이다
        const touches = (item: { entry: string }) => overlaps(item) || namedTargets(text, entryTool(item.entry)).some((target) => blocksTarget(item.entry, target))
        const denyCover = entries.find((item) => item.kind === "deny" && covers(item))
        const denyOverlap = entries.find((item) => item.kind === "deny" && touches(item))
        const allow = entries.find((item) => item.kind === "allow" && overlaps(item))
        const entry = denyCover ?? denyOverlap ?? allow
        if (entry) {
          const line =
            para.lines.find(
              (item) => namedTargets(item.text, entryTool(entry.entry)).some((target) => blocksTarget(entry.entry, target)) || permissionTokens(entry.entry).some((token) => item.text.includes(token)),
            )?.n ?? para.lines[0].n
          const blocks = entry.kind === "deny" && covers(entry)
          found.push({
            file: rule.path,
            line,
            axis: "도구 대체",
            verdict: blocks ? "제거" : "보류",
            action: blocks ? "문장을 지운다. permissions 항목이 있다" : entry.kind === "deny" ? "deny 항목의 동작이 그 금지와 같은지 확인한다" : "allow 항목은 금지를 대신하지 않는다",
            evidence: `${entry.path}:${entry.line} 키 permissions.${entry.kind} ${entry.entry}`,
            grade: blocks ? "도구 대체" : "추정",
          })
        }
      }
      for (const topic of HOOK_TOPICS) {
        const line = matchLine(para, topic.when)
        if (!line) continue
        const hook = hooks.find((item) => item.event === topic.event && topic.enforcedBy.some((pattern) => pattern.test(item.base)))
        found.push({
          file: rule.path,
          line,
          axis: "도구 대체",
          verdict: hook ? "제거" : "추가",
          action: hook ? "문장을 지운다. PreToolUse 훅이 있다" : "PreToolUse 훅을 만든다",
          evidence: hook ? hookEvidence(hook) : `${files[0].path} 훅 ${topic.event} 없음`,
          grade: "도구 대체",
        })
      }
      for (const topic of GIT_TOPICS) {
        const line = matchLine(para, topic.when)
        if (!line) continue
        if (!git) {
          found.push({
            file: rule.path,
            line,
            axis: "도구 대체",
            verdict: "보류",
            action: "git 훅 디렉터리를 주지 않았다",
            evidence: `git 훅 ${topic.hooks[0]} 목록 없음`,
            grade: "추정",
          })
          continue
        }
        const hook = git.find((item) => topic.hooks.includes(item.name))
        found.push({
          file: rule.path,
          line,
          axis: "도구 대체",
          verdict: !hook ? "추가" : hook.runs ? "제거" : "보류",
          action: !hook ? `git 훅을 만든다. 이름은 ${topic.hooks[0]} 다` : hook.runs ? "문장을 지운다. git 훅이 있다" : "git 훅에 실행 권한이 없어 git 이 돌리지 않는다. 권한을 준 뒤 다시 본다",
          evidence: hook ? gitHookEvidence(hook) : `git 훅 ${topic.hooks[0]} 없음`,
          grade: hook && !hook.runs ? "추정" : "도구 대체",
        })
      }
      for (const topic of SKILL_TOPICS) {
        const line = matchLine(para, topic.when)
        if (!line) continue
        if (!skills) {
          found.push({
            file: rule.path,
            line,
            axis: "스킬 소유",
            verdict: "보류",
            action: "스킬 디렉터리를 주지 않았다",
            evidence: `스킬 ${topic.skill} 대조 없음`,
            grade: "추정",
          })
          continue
        }
        const docs = skillDocs(skills, topic.skill)
        const same = findSame(docs, topic.same)
        const missing = pjoin(skills, topic.skill, "SKILL.md")
        found.push({
          file: rule.path,
          line,
          axis: "스킬 소유",
          verdict: same ? "제거" : "추가",
          action: same ? "그 줄이 같은 규칙이면 개인 지침에서 지운다" : "스킬로 옮기는 요청을 낸다",
          evidence: same ? `${same.file}:${same.line}` : docs.length ? `${docs[0]}:1 같은 규칙 없음` : `${missing} 없음`,
          grade: "실측",
        })
      }
    }
  }
  // 목록 앞 줄에서 나온 후보는 항목마다 되풀이된다
  const key = (item: Candidate): string => JSON.stringify(item)
  return found.filter((item, i) => found.findIndex((other) => key(other) === key(item)) === i)
}

function permissionTokens(entry: string): string[] {
  return [...entry.matchAll(TOKEN)].map((match) => match[0]).filter((token) => !/^\d+$/.test(token))
}

function sentenceTool(text: string): string | null {
  if (/읽지/.test(text)) return "Read"
  if (/고치지|수정하지|편집하지|쓰지\s*않/.test(text)) return "Edit"
  if (/실행하지|돌리지\s*않/.test(text)) return "Bash"
  return null
}

function entryTool(entry: string): string {
  return /^([A-Za-z]+)\(/.exec(entry)?.[1] ?? ""
}

// 문장이 이름으로 적은 대상. 백틱 조각과 백틱 밖의 영문 낱말이다. 명령은 인자까지 한 대상이다
function namedTargets(sentence: string, tool: string): string[] {
  const quoted = [...sentence.matchAll(/`([^`]+)`/g)].map((match) => match[1])
  const word = tool === "Bash" ? /[\w.~/@:=*-]+(?: +[\w.~/@:=*-]+)*/g : /[\w.~/@:=*-]+/g
  const bare = [...sentence.replace(/`[^`]*`/g, " , ").matchAll(word)].map((match) => match[0].replace(/[.:]+$/, "")).filter((text) => /[A-Za-z]/.test(text))
  return [...quoted, ...bare].map((text) => text.trim().replace(/^\.\//, "").replace(/\/$/, ""))
}

// 항목이 그 대상 전체를 막는가. 일부 낱말만 같으면 다른 대상이다
function blocksTarget(entry: string, target: string): boolean {
  const spec = /^[A-Za-z]+\((.+)\)$/.exec(entry)?.[1]
  if (!spec) return false
  const wide = /(?::\*| \*|\/\*\*?)$/.test(spec)
  // 와일드카드 없는 명령은 인자가 더 붙은 명령을 막지 않는다
  if (entryTool(entry) === "Bash" && !wide) return false
  const base = spec.replace(/^(?:\.\/|\*\*\/)/, "").replace(/(?::\*| \*|\/\*\*?|\/)$/, "")
  return base !== "" && !base.includes("*") && (target === base || target.startsWith(`${base}${entryTool(entry) === "Bash" ? " " : "/"}`))
}

// 이름으로 적은 것이 금지의 목적어인가. `이름 은 (직접) 읽지` 처럼 조사 뒤에 금지형이 바로 와서 문장이 끝나고 앞에 다른 목적어가 없거나,
// `다음은 읽지 않는다` 에 이어지는 목록이어야 한다. 그 밖의 꼴은 참고나 조건으로 적은 이름일 수 있다
function isObject(sentence: string, targets: string[], tool: string): boolean {
  const head = sentence.slice(0, Math.min(...targets.map((target) => sentence.indexOf(target))))
  const tail = sentence.slice(Math.max(...targets.map((target) => sentence.lastIndexOf(target) + target.length))).replace(/^[/`]+/, "")
  if (!tail.trim()) return new RegExp(`(?:다음|아래).*${BANNED[tool]}${BAN_END}\n`).test(head)
  const direct = new RegExp(`^\\s*(?:[가-힣]{1,5})?(?:은|는|을|를)\\s+(?:(?:절대로?|직접|함부로|임의로|다시|손으로)\\s+)*${BANNED[tool]}${BAN_END}$`)
  return direct.test(tail) && !/[가-힣A-Za-z0-9](?:은|는|을|를)\s/.test(head)
}

// 금지 항목들이 문장 하나가 금지한 것을 모두 막을 때, 그 문장의 대상을 낸다
function coveredTargets(text: string, denies: string[]): string[] {
  // 이름만 적은 항목은 앞 문장에 이어지는 대상이다
  for (const sentence of text.split(/(?<=[.!?])\s+(?!(?:[-*+]|\d+[.)])\s+`[^`\n]+`\s*(?:\n|$))/)) {
    // `.env 말고는`, `.env 뿐 아니라` 는 적은 이름 밖의 것을 금지한다
    if (!PROHIBITION.test(sentence) || /말고|외에|제외|빼고|뿐/.test(sentence)) continue
    const tool = sentenceTool(sentence)
    const actions = Object.keys(ACTIONS).filter((name) => ACTIONS[name].test(sentence))
    if (tool === null || actions.length !== 1 || actions[0] !== tool) continue
    const targets = namedTargets(sentence, tool)
    // `.env 와 비밀 파일` 처럼 이름 없이 말로 적은 대상이 함께 있으면 막는지 알 수 없다
    const items = sentence.match(/^\s*(?:[-*+]|\d+[.)])\s/gm)?.length ?? 0
    const joined = Math.max(0, items - 1) + (sentence.match(/[,、]|[\p{L}\p{N}_`]\s?(?:와|과|나|이나|랑|이랑)\s|\s(?:및|또는)\s/gu)?.length ?? 0)
    if (!targets.length || joined >= targets.length || !isObject(sentence, targets, tool)) continue
    if (targets.every((target) => denies.some((entry) => entryTool(entry) === tool && blocksTarget(entry, target)))) return targets
  }
  return []
}

function render(files: SettingsFile[], hooks: HookHit[], git: GitHook[] | null, found: Candidate[]): string {
  const lines = [...inventory(files, hooks, git), "후보:"]
  if (!found.length) lines.push("없음")
  for (const item of found) {
    lines.push(`대상: ${item.file}:${item.line}`, `축: ${item.axis}`, `판정: ${item.verdict}`, `안: ${item.action}`, `근거: ${item.evidence}`, `등급: ${item.grade}`, "")
  }
  return `${lines.join("\n").replace(/\n$/, "")}\n`
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseCli(argv, SPEC)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    write(2, `${USAGE}find_axis_candidates.ts: error: ${error.message}\n`)
    return 2
  }
  if (parsed.help) {
    write(1, `${USAGE}\n`)
    return 0
  }
  const rulePaths = parsed.options.rules as string[]
  const settingPaths = parsed.options.settings as string[]
  const rules: { path: string; text: string }[] = []
  for (const path of rulePaths) {
    const loaded = loadRules(path)
    if (typeof loaded === "string") {
      write(2, `${loaded}\n`)
      return 2
    }
    rules.push(loaded)
  }
  const files: SettingsFile[] = []
  for (const path of settingPaths) {
    const loaded = loadSettings(path)
    if (typeof loaded === "string") {
      write(2, `${loaded}\n`)
      return 2
    }
    files.push(loaded)
  }
  const skills = parsed.options.skills as string | undefined
  if (skills !== undefined && !isDir(skills)) {
    write(2, `디렉터리가 아니다: ${skills}\n`)
    return 2
  }
  const gitPath = parsed.options["git-hooks"] as string | undefined
  let git: GitHook[] | null = null
  if (gitPath !== undefined) {
    const loaded = gitHooks(gitPath)
    if (typeof loaded === "string") {
      write(2, `${loaded}\n`)
      return 2
    }
    git = loaded
  }
  const hooks = files.flatMap(hooksOf)
  const found = candidatesOf(rules, files, hooks, git, skills)
  write(1, render(files, hooks, git, found))
  return found.length ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
