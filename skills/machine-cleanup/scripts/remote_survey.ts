#!/usr/bin/env node
// 서버 설정에 적은 항목 가운데 서버에서 스크립트로 읽어야 하는 것을 조사해 JSON 으로 낸다. 서버에서 돈다(Node 24).
// 설정이 가리키는 이미지, 백업, git 저장소, Claude·Codex 대화 기록, Hermes 세션이다. 나머지는 server_survey.ts 가 조사한다.
//
// 사용법(server_survey.ts 가 remote.ts 로 보내 부른다):
//   remote_survey.ts --config CONFIG [--no-fetch] [--no-check-prs] [--gh-timeout SEC]
//   remote_survey.ts --config CONFIG --only-images      설정이 가리키는 이미지만. server_delete.ts 가 지우기 직전에 부른다
//   remote_survey.ts --config CONFIG --only-owned       지킬 경로가 거치는 자리만. server_delete.ts 가 지우기 직전에 부른다
//
// CONFIG 는 대상 파일의 설정 JSON 이다. 적지 않은 항목의 절은 내지 않는다. 이 스크립트는 서버 값을 기본값으로 갖지 않는다.
// 아무것도 지우지 않는다. 바꾸는 것은 `git fetch --prune` 의 원격 ref 뿐이다.
// 운영 checkout(CONFIG 의 checkout 과 같은 저장소)의 fetch 만 `flock -E 75 -w 300 <잠금> git fetch` 로 감싸고,
// 잠금을 얻지 못하면 그 저장소의 fetch 만 건너뛰고 fetch 칸에 「잠금 실패」 를 적는다. 설정에 잠금이 없으면 그냥 돌린다.
// 등급은 매기지 않는다. 등급과 원인 판정은 server_classify.ts 가 한다.
// 절 하나가 실패하면 그 절에 error 를 적고 나머지를 계속한다. orca 는 부르지 않는다(리눅스의 orca 는 화면 낭독기일 수 있다).
//
// 워크트리 사용 확인은 이 사용자 uid 의 프로세스 가운데 `/proc/<pid>/cwd` 가 그 워크트리 아래인 것이 있는지로 본다.
// 같은 uid 인데 cwd 를 읽지 못한 프로세스가 하나라도 있으면 모든 워크트리의 사용 여부를 「확인하지 못함」 으로 둔다.
// 환경 변수 HS_ROOT 는 테스트용이다. `/proc` 앞에 붙는다.
//
// 종료 코드: 0 조사 완료, 2 인자나 CONFIG 오류.

import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { parseArgs } from "node:util"
import { isMain, runText, write } from "./io.ts"
import { keepReason, type OwnedLinks, plainPath, under } from "./lib/owned_paths.ts"
import { nfc, oddAt } from "./lib/plain_text.ts"
import { isSystemFolder } from "./lib/server_config.ts"
import { DEFAULT_GH_TIMEOUT, reportWorktree, surveyRepo } from "./lib/git_survey.ts"
import { claudeProjectsDir, dirSizes, expandLogDirs, findOrphanSessions, isAgent, parsePs } from "./lib/session_survey.ts"

type Json = Record<string, any>

export const LOCK_FAILED = 75
export const LOG_DIRS = ["~/.claude/projects", "~/.codex/sessions"]
const AGENT_OLD_HOURS = 24

// 환경 변수는 부를 때 읽는다. 테스트가 main 을 같은 프로세스에서 환경을 바꿔 가며 부른다
const homeDir = (): string => process.env.HOME || homedir()
export const expandHome = (path: string, home = homeDir()): string => (path === "~" ? home : path.startsWith("~/") ? `${home}/${path.slice(2)}` : path)
const sys = (path: string): string => `${process.env.HS_ROOT ?? ""}${path}`

const run = (argv: string[], timeoutSec = 60): string | null => {
  const done = runText(argv, { timeoutSec, closeStdin: true })
  return done.failure || done.code !== 0 ? null : done.stdout
}

// ---------- 이미지 ----------

export function envFile(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=")
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      values[key] = line
        .slice(eq + 1)
        .trim()
        .replace(/^["']+|["']+$/g, "")
  }
  return values
}

// Compose 처럼 `${VAR}`, `${VAR:-기본}`, `${VAR-기본}`, `${VAR:?메시지}` 를 .env 값으로 푼다. 풀지 못하면 null
export function expandVars(value: string, env: Record<string, string>): string | null {
  let failed = false
  const out = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|-|:\?|\?)?([^}]*)\}/g, (_m, name: string, op: string | undefined, def: string) => {
    if (env[name]) return env[name]
    if (op === ":-" || op === "-") return def
    failed = true
    return ""
  })
  return failed ? null : out
}

// 정말 없는지. 권한이 없거나 중간에 끊긴 링크가 있으면 없는 것이 아니라 읽지 못한 것이다
function absent(error: unknown, path: string): boolean {
  if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
  for (let at = path; at.includes("/"); at = at.slice(0, at.lastIndexOf("/"))) if (at && mtimeOf(at) !== null) return existsSync(at)
  return true
}

// checkout 기준 상대 glob(`*` 는 경로 한 마디)을 파일 목록으로 푼다. 링크는 가리키는 파일로 본다.
// 없는 것이 아니라 읽지 못한 폴더나 파일, 끊긴 링크는 problems 에 넣는다
export function globFiles(root: string, pattern: string, problems: string[]): string[] {
  let found = [root]
  const parts = pattern.split("/").filter(Boolean)
  for (const [i, part] of parts.entries()) {
    const next: string[] = []
    const re = new RegExp(
      `^${part
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")}$`,
    )
    for (const base of found) {
      if (!part.includes("*") && !part.includes("?")) {
        next.push(`${base}/${part}`)
        continue
      }
      let names: string[] = []
      try {
        names = readdirSync(base)
      } catch (error) {
        if (!absent(error, base)) problems.push(`${base} 를 읽지 못했다`)
        continue
      }
      for (const name of names.sort()) if (re.test(name)) next.push(`${base}/${name}`)
    }
    found = next
    if (i === parts.length - 1)
      found = found.filter((f) => {
        try {
          return statSync(f).isFile()
        } catch (error) {
          if (!absent(error, f)) problems.push(`${f} 를 읽지 못했다`)
          return false
        }
      })
  }
  return found
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const isFile = (path: string): boolean => {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

export const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

// 내용 해시로 태그를 정하는 이미지의 지금 태그. 파일이 하나라도 없으면 null
export function contentTag(name: string, files: string[], length: number): string | null {
  const hash = createHash("sha256")
  for (const file of files) {
    let data: Buffer
    try {
      data = readFileSync(file)
    } catch {
      return null
    }
    hash.update(data)
  }
  return `${name}:${hash.digest("hex").slice(0, length)}`
}

export type ConfiguredImages = { refs: string[]; unresolved: string[]; problems: string[] }

// Compose 의 image, Dockerfile 의 FROM, settings 의 image, 내용 해시 태그가 지금 쓰도록 정한 이미지다.
// 맞는 파일이 없는 경로나 읽지 못한 파일은 problems, 변수를 풀지 못한 이름은 unresolved 다. 말없이 빼면 그것이 지키던 이미지가 후보가 된다
export function configuredImages(checkout: string, spec: Json): ConfiguredImages {
  const refs = new Set<string>()
  const unresolved = new Set<string>()
  const problems: string[] = []
  const filesOf = (kind: string): { file: string; text: string }[] =>
    (spec[kind] ?? []).flatMap((pattern: string) => {
      const files = globFiles(checkout, pattern, problems)
      if (!files.length) problems.push(`${kind} 의 ${pattern} 에 맞는 파일이 없다`)
      return files.flatMap((file) => {
        const text = readText(file)
        if (text === null) problems.push(`${file} 을 읽지 못했다`)
        return text === null ? [] : [{ file, text }]
      })
    })
  const add = (ref: string) => (ref.includes("$") ? unresolved : refs).add(ref)
  for (const { file, text } of filesOf("compose")) {
    const envPath = `${file.slice(0, file.lastIndexOf("/"))}/.env`
    let env: Record<string, string> = {}
    try {
      env = envFile(readFileSync(envPath, "utf8"))
    } catch (error) {
      if (!absent(error, envPath)) problems.push(`${envPath} 를 읽지 못했다`)
    }
    for (const m of text.matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)) add(expandVars(m[1], env) || m[1])
  }
  for (const { text } of filesOf("dockerfile")) for (const m of text.matchAll(/^\s*FROM\s+(?:--\S+\s+)*(\S+)/gm)) add(m[1])
  for (const { file, text } of filesOf("settings")) {
    try {
      const image = JSON.parse(text)?.image
      if (typeof image === "string") add(image)
    } catch {
      problems.push(`${file} 의 JSON 을 읽지 못했다`)
    }
  }
  for (const t of spec.content_tags ?? []) {
    const ref = contentTag(
      t.name,
      t.files.map((f: string) => `${checkout}/${f}`),
      t.length,
    )
    if (ref) refs.add(ref)
    else problems.push(`content_tags 의 ${t.name} 이 쓰는 파일을 읽지 못했다`)
  }
  return { refs: [...refs].sort(), unresolved: [...unresolved].sort(), problems }
}

// 설정이 가리키는 이미지. 하나라도 확인하지 못했거나 찾은 것이 없으면 오류다
export function configuredSection(cfg: Json): Omit<ConfiguredImages, "problems"> | { error: string } {
  const checkout = expandHome(cfg.checkout)
  if (!isDir(checkout)) return { error: `checkout 폴더가 없다: ${cfg.checkout}` }
  const { refs, unresolved, problems } = configuredImages(checkout, cfg.configured_images)
  if (problems.length) return { error: problems.join(" / ") }
  return refs.length || unresolved.length ? { refs, unresolved } : { error: `checkout 아래에서 이미지를 가리키는 파일을 하나도 찾지 못했다: ${cfg.checkout}` }
}

// ---------- 백업 ----------

export type BackupRule = { key: string; re: RegExp; keep: string }

// 보관 규칙 문서의 `## SECTION` 절. body 는 제목으로 보이는 첫 줄 앞까지다.
// unread 는 규칙으로 읽지 않지만 사람이 이 절의 규칙으로 적었을 수 있는 줄이다. body 뒤부터 다음 `## ` 절 앞까지와, 제목이 같은 다른 절이다.
// 거기에 규칙 꼴의 줄이 있으면 problem 으로 막는다.
//
// 코드 블록, HTML, 제목이 아닐 수 있는 `#` 줄이 있으면 절이 어디서 끝나는지 알 수 없다. 끝을 짐작하지 않고 problem 으로 막는다.
// 코드 블록과 HTML 블록은 줄 맨 앞(빈칸, 목록과 인용 기호 뒤)에서만 시작한다. 줄 중간의 `<db>` 나 `<br>` 은 뒤의 제목을 가리지 않는다
const HEADING = /^(?:#|\s*=+\s*$|\s*-+\s*$)/
const NEXT_SECTION = /^#{1,2}(?=[ \t]|$)/
const UNSURE = /^(?:[\s>*+-]|\d+[.)])*(?:`{3}|~{3}|<[!?/a-z])|^\s+#|^#{1,6}[^# \t]|^#{7}/i

function ruleSection(markdown: string, section: string): { body: string[]; unread: string[]; problem: string | null } {
  const lines = nfc(markdown).split(/\r?\n/)
  const title = nfc(section)
  const start = lines.indexOf(`## ${title}`) + 1
  if (!start) return { body: [], unread: [], problem: null }
  const find = (from: number, test: (line: string) => boolean): number => {
    const at = lines.findIndex((line, i) => i >= from && test(line))
    return at < 0 ? lines.length : at
  }
  const end = find(start, (line) => HEADING.test(line))
  const again = lines.flatMap((line, i) => (i !== start - 1 && /^\s*#+\s/.test(line) && line.replace(/^[\s#]+|[\s#]+$/g, "") === title ? [i + 1] : []))
  const unread = [end, ...again].flatMap((from) =>
    lines
      .slice(
        from,
        find(from, (line) => line.startsWith("## ")),
      )
      .map((line, i) => ({ line, at: from + i + 1 })),
  )
  const unsure = find(start, (line) => UNSURE.test(line))
  const missed = unread.find(({ line }) => readRows([line]).length)
  let problem: string | null = null
  if (unsure < find(start, (line) => NEXT_SECTION.test(line)))
    problem = `${unsure + 1}번째 줄 때문에 절이 어디서 끝나는지 알 수 없다. 코드 블록, HTML, 주석이면 그것만 절 밖으로 옮기고 규칙 줄은 절 안에 남긴다. # 줄이면 제목은 줄 맨 앞에 # 과 일반 공백으로 다시 쓰고, 제목이 아닌 글은 # 을 뺀다`
  else if (missed)
    problem = `${missed.at}번째 줄의 규칙을 읽지 않았다. 절이 그 앞의 제목에서 끝났거나 제목이 같은 절이 또 있다. 규칙 줄은 절 안에 남긴다. 절 제목 바로 아래의 표 하나로 모은다. 보관 규칙이 아닌 표면 그 앞의 제목을 "## " 로 시작하는 다른 이름으로 적는다`
  return { body: lines.slice(start, end), unread: unread.map(({ line }) => line), problem }
}

// 절을 일부만 읽게 되어 막는 까닭. 없으면 null
export const sectionProblem = (markdown: string, section: string): string | null => ruleSection(markdown, section).problem

// 보관 규칙 문서의 `## SECTION` 절 표를 읽는다. 첫 칸이 `용도/` 인 줄만 규칙이고 마지막 칸이 보관 규칙이다.
// `{서비스}` 같은 자리는 아무 이름과 맞는다. 자리가 없는 용도를 먼저 본다. 절이 없으면 빈 목록이다.
// problem 이 있어도 빈 목록이다. 일부만 읽으면 나머지가 지키던 백업이 말없이 "표에 없음" 이 된다
export function backupRules(markdown: string, section: string): BackupRule[] {
  const { body, problem } = ruleSection(markdown, section)
  return problem ? [] : readRows(body).sort((a, b) => Number(a.key.includes("{")) - Number(b.key.includes("{")))
}

function readRows(lines: string[]): BackupRule[] {
  const rules: BackupRule[] = []
  for (const line of lines) {
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim())
    const m = cells.length >= 4 ? /^`([^`]+)\/`$/.exec(cells[0]) : null
    if (!m) continue
    const pattern = m[1].replace(/[.+^$()|[\]\\*?]/g, "\\$&").replace(/\{[^}]+\}/g, ".+")
    rules.push({ key: m[1], re: new RegExp(`^${pattern}$`), keep: cells[cells.length - 1] })
  }
  return rules
}

// 표에 `용도/` 가 아니라 `용도` 로 적힌 이름. 규칙으로 읽히지 않아 "표에 없음" 이 되므로 따로 가려낸다
export function slashless(markdown: string, section: string, label: string): boolean {
  const { body, unread } = ruleSection(markdown, section)
  return [...body, ...unread].some((line) => line.trim().replace(/^\|/, "").split("|")[0].trim() === `\`${nfc(label)}\``)
}

export const ruleFor = (label: string, rules: BackupRule[]): BackupRule | null => rules.find((r) => r.re.test(nfc(label))) ?? null

// 경로 아래 파일 크기 합. 읽지 못한 곳이 있으면 complete 가 false 다(du 와 달리 장치를 넘지 않는 것은 보지 않는다)
export function treeSize(path: string): { size: number | null; complete: boolean } {
  let size = 0
  let complete = true
  const stack = [path]
  let any = false
  while (stack.length) {
    const cur = stack.pop()!
    let st
    try {
      st = lstatSync(cur)
    } catch {
      complete = false
      continue
    }
    any = true
    if (st.isDirectory()) {
      try {
        for (const name of readdirSync(cur)) stack.push(`${cur}/${name}`)
      } catch {
        complete = false
      }
    } else size += st.size
  }
  return { size: any ? size : null, complete }
}

// 자신의 수정 시각과 하위 전체의 항목 수, 크기, 가장 늦은 수정 시각. 깊은 곳에 생기거나 바뀐 것도 드러난다. 하나라도 읽지 못하면 null
export function treeMark(path: string): string | null {
  let count = 0
  let size = 0
  let latest = 0
  const stack = [path]
  try {
    const own = lstatSync(path).mtimeMs
    while (stack.length) {
      const cur = stack.pop()!
      const st = lstatSync(cur)
      count += 1
      latest = Math.max(latest, st.mtimeMs)
      if (st.isDirectory()) for (const name of readdirSync(cur)) stack.push(`${cur}/${name}`)
      else size += st.size
    }
    return `${own}:${count}:${size}:${latest}`
  } catch {
    return null
  }
}

const mtimeOf = (path: string): number | null => {
  try {
    return lstatSync(path).mtimeMs / 1000
  } catch {
    return null
  }
}

// 보관 규칙 문서의 경로. 상대 경로는 checkout 기준이다. 적지 않았으면 null
export const rulesPath = (cfg: Json): string | null =>
  cfg.backup.rules === undefined ? null : /^[/~]/.test(cfg.backup.rules) ? expandHome(cfg.backup.rules) : `${expandHome(cfg.checkout)}/${cfg.backup.rules}`

// 설정에 표를 적었는데 읽지 못하면 어느 백업이 규칙에 걸리는지 모른다. error 는 설정이 틀렸을 수 있어 조사 실패이고,
// refused 는 문서에 이상한 글자가 있어 백업 삭제만 거부한다
export function readRules(cfg: Json): { rules: BackupRule[]; error?: string; refused?: string } {
  const path = rulesPath(cfg)
  if (path === null) return { rules: [] }
  const doc = readText(path)
  const odd = oddAt(doc ?? "")
  if (odd) return { rules: [], refused: `보관 규칙 표를 읽지 못했다. ${cfg.backup.rules} 의 ${odd}` }
  const rules = backupRules(doc ?? "", cfg.backup.section)
  return rules.length
    ? { rules }
    : {
        rules,
        error: `보관 규칙 표를 읽지 못했다. ${cfg.backup.rules} 와 그 안의 "## ${cfg.backup.section}" 절을 확인한다. ${sectionProblem(doc ?? "", cfg.backup.section) ?? "절이 있는지, 표의 첫 칸이 `용도/` 꼴인지 본다"}`,
      }
}

// 커널처럼 앞에서부터 한 마디씩 걸으며 링크를 푼다. 링크 대상의 `..` 은 글자로 지우지 않고 그때까지 푼 자리에서 올라간다.
// passed 는 걸으며 지난 링크와 `..` 으로 되돌아 나온 폴더다. 그 자리를 지우면 마지막 자리(end)가 밖이어도 경로를 쓸 수 없다.
// 아직 없는 마디는 적힌 대로 둔다. unknown 은 어디를 거치는지 모르는 이유다. null 이 아니면 end 와 passed 는 일부일 뿐이다.
// 권한이 없거나 이름이 깨진 마디를 만나도 적힌 대로 두고 계속 걷는다. 거기까지 지난 자리도 비교에 쓴다
export function walkLinks(path: string): { end: string; passed: string[]; unknown: string | null } {
  const parts = (p: string): string[] => p.split("/").filter((part) => part !== "" && part !== ".")
  const rest = parts(path)
  const passed: string[] = []
  let cur = ""
  let links = 0
  let unknown: string | null = null
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === "..") {
      passed.push(cur || "/")
      cur = cur.slice(0, Math.max(cur.lastIndexOf("/"), 0))
      continue
    }
    const here = `${cur}/${part}`
    const { to, why } = linkTarget(here)
    unknown ??= why
    if (to === null) {
      cur = here
      continue
    }
    // 리눅스의 한도다
    if (++links > 40) return { end: path, passed, unknown: "링크가 서로를 가리키거나 너무 길게 이어져" }
    passed.push(here)
    if (to.startsWith("/")) cur = ""
    rest.unshift(...parts(to))
  }
  return { end: cur || "/", passed, unknown }
}

// 링크의 대상. 링크가 아니거나 없는 것이면 to 가 null 이고, 확인하지 못했으면 why 가 그 이유다
function linkTarget(path: string): { to: string | null; why: string | null } {
  try {
    const bytes = readlinkSync(path, { encoding: "buffer" })
    const to = bytes.toString("utf8")
    // UTF-8 이 아닌 글자는 U+FFFD 로 바뀌어, 있는 폴더도 없는 것으로 보인다
    return Buffer.from(to).equals(bytes) ? { to, why: null } : { to: null, why: "링크가 가리키는 이름이 UTF-8 이 아니어서" }
  } catch (error) {
    const known = ["EINVAL", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
    return { to: null, why: known ? null : "볼 권한이 없거나 읽지 못해" }
  }
}

// 링크를 따라간 실제 경로. 확인하지 못했으면 null
const realOf = (path: string): string | null => {
  const { end, unknown } = walkLinks(expandHome(path))
  return unknown === null ? end : null
}

// 설정의 owned_paths 마다 거치는 자리. 아직 없는 경로는 있는 데까지 푼 것이다
export function ownedLinks(cfg: Json): OwnedLinks {
  const places = (path: string): string[] | null => {
    const { end, passed, unknown } = walkLinks(expandHome(path))
    return unknown !== null ? null : passed.length ? [...passed, end] : []
  }
  return Object.fromEntries((cfg.owned_paths ?? []).map((o: Json) => [o.path, places(o.path)]))
}

// 통째로 지울 경로를 설정의 owned_paths 때문에 남겨야 하는 이유. 지워도 되면 null 이다.
// 소유한 경로가 그 안을 거치기만 해도, 소유한 경로 가운데 어디를 거치는지 모르는 것이 있어도 남긴다
export function ownerOnDisk(path: string, cfg: Json): string | null {
  const owned: Json[] = cfg.owned_paths ?? []
  const reals = Object.fromEntries(["~", path, ...owned.map((o) => o.path as string)].map((p) => [p, realOf(p)]))
  return keepReason([path], owned, homeDir(), true, reals, ownedLinks(cfg))
}

// 백업 루트 아래에 홈이나 운영 폴더가 있으면 그 이유. 바로 아래 폴더가 정리 후보가 되어 홈이나 checkout 을 지울 수 있다
export function backupRootProblem(cfg: Json): string | null {
  if (!existsSync(expandHome(cfg.backup.root))) return null
  const { end: root, unknown: lost } = walkLinks(expandHome(cfg.backup.root))
  const unsure = (path: string, why: string): string => `${why} 어디를 거치는지 알 수 없다: ${path}`
  if (lost !== null) return unsure(cfg.backup.root, lost)
  // 링크를 따라간 실제 자리도 백업 폴더여야 한다
  if (isSystemFolder(root)) return `백업 루트가 시스템 폴더나 홈 폴더를 가리킨다(${root})`
  // 저장 방식(NFC, NFD)만 다른 이름은 열리지 않으므로 적힌 글자도 맞춰 비교한다
  const plain = (path: string): string => plainPath(path, homeDir())
  const tops = [root, cfg.backup.root].map(plain)
  for (const path of ["~", cfg.checkout, cfg.lock, cfg.hermes?.data, ...(cfg.repos ?? []).map((r: Json) => r.path)]) {
    if (path === undefined) continue
    const { end, passed, unknown } = walkLinks(expandHome(path))
    const inside = [path, end, ...passed].map(plain).find((p) => tops.some((top) => top === "/" || under(p, top)))
    if (inside !== undefined) return `백업 루트 아래에 다른 용도의 폴더가 있다: ${path === "~" ? "홈 폴더" : path}${inside === plain(path) ? "" : `(링크를 따라가면 ${inside})`}`
    if (unknown !== null) return unsure(path, unknown)
  }
  for (const { path } of cfg.owned_paths ?? []) {
    const { unknown } = walkLinks(expandHome(path))
    if (unknown !== null) return unsure(path, unknown)
  }
  return null
}

function backupsSection(cfg: Json): Json {
  const root = expandHome(cfg.backup.root)
  const problem = backupRootProblem(cfg)
  if (problem) return { root: cfg.backup.root, error: problem, rows: [] }
  const { rules, ...unread } = readRules(cfg)
  // 규칙을 적었는데 읽지 못하면 규칙이 지키는 백업까지 후보가 된다
  if (unread.error ?? unread.refused) return { root: cfg.backup.root, ...unread, rows: [] }
  let labels: string[]
  try {
    labels = readdirSync(root)
      .filter((n) => {
        try {
          return lstatSync(`${root}/${n}`).isDirectory()
        } catch {
          return false
        }
      })
      .sort()
  } catch (error) {
    return { root: cfg.backup.root, error: `백업 루트를 읽지 못했다: ${(error as NodeJS.ErrnoException).code ?? error}`, rows: [] }
  }
  const path = rulesPath(cfg)
  const doc = path === null ? "" : (readText(path) ?? "")
  const rows = labels.map((label) => {
    const dir = `${root}/${label}`
    const { size, complete } = treeSize(dir)
    let entries: { name: string; mtime: number | null; mark: string | null }[] = []
    try {
      entries = readdirSync(dir)
        .sort()
        .map((name) => ({ name, mtime: mtimeOf(`${dir}/${name}`), mark: treeMark(`${dir}/${name}`) }))
    } catch {
      entries = []
    }
    const rule = ruleFor(label, rules)
    return {
      label,
      kept: ownerOnDisk(dir, cfg),
      entries,
      size,
      complete,
      mtime: mtimeOf(dir),
      rule: rule?.keep ?? null,
      rule_key: rule?.key ?? null,
      misread: rule === null && doc !== "" && slashless(doc, cfg.backup.section, label),
    }
  })
  return { root: cfg.backup.root, rules_found: rules.length > 0, rows: rows.sort((a, b) => (b.size ?? 0) - (a.size ?? 0)) }
}

// /proc 의 pid 목록. 읽지 못하면 null 이다. 빈 목록으로 다루면 「쓰는 프로세스 없음」 으로 잘못 읽힌다
const procPids = (): string[] | null => {
  try {
    return readdirSync(sys("/proc")).filter((n) => /^\d+$/.test(n))
  } catch {
    return null
  }
}

// ---------- git ----------

// 이 uid 의 프로세스 cwd 목록. 같은 uid 인데 cwd 를 읽지 못한 프로세스 수를 함께 낸다.
// /proc 목록을 읽지 못하면 unreadable 을 1 이상으로 두어 「확인하지 못함」 이 되게 한다
export function procCwds(uid: number): { cwds: Set<string>; unreadable: number; unreadableNames: string[] } {
  const cwds = new Set<string>()
  let unreadable = 0
  const unreadableNames: string[] = []
  const pids = procPids()
  if (pids === null) return { cwds, unreadable: 1, unreadableNames: ["/proc 목록"] }
  for (const pid of pids) {
    const status = readText(sys(`/proc/${pid}/status`))
    if (status === null) {
      // 그 사이 끝난 프로세스면 디렉터리도 없다. 디렉터리가 있는데 status 를 못 읽으면 확인하지 못한 것이다
      if (mtimeOf(sys(`/proc/${pid}`)) !== null) {
        unreadable += 1
        unreadableNames.push(`pid ${pid}`)
      }
      continue
    }
    const owner = /^Uid:\s+(\d+)/m.exec(status)
    if (!owner || Number(owner[1]) !== uid) continue
    try {
      cwds.add(readlinkSync(sys(`/proc/${pid}/cwd`)))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ESRCH") {
        unreadable += 1
        unreadableNames.push(/^Name:\s*(.*)$/m.exec(status!)?.[1] ?? "?")
      }
    }
  }
  return { cwds, unreadable, unreadableNames }
}

function gitSection(cfg: Json, opts: { fetch: boolean; checkPrs: boolean; ghTimeout: number }): Json {
  const uid = process.getuid?.() ?? -1
  const { cwds, unreadable, unreadableNames } = procCwds(uid)
  const checkout = cfg.checkout === undefined ? null : expandHome(cfg.checkout).replace(/\/+$/, "")
  const repos: Json[] = []
  for (const r of cfg.repos) {
    const path = expandHome(r.path).replace(/\/+$/, "")
    const entry: Json = { path: r.path, survey_only: Boolean(r.survey_only), build_worktrees: r.build_worktrees ?? [], ops: path === checkout }
    if (mtimeOf(`${path}/.git`) === null) {
      repos.push({ ...entry, error: "git 저장소가 아니다" })
      continue
    }
    if (opts.fetch) {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
      // 없는 잠금 파일을 flock 에 넘기면 빈 파일이 생겨, 다음 조사가 배포 잠금이 있는 것으로 읽는다
      const argv = ["git", "-C", path, "fetch", "--prune", "origin"]
      const done = runText(entry.ops && cfg.lock && existsSync(expandHome(cfg.lock)) ? ["flock", "-E", String(LOCK_FAILED), "-w", "300", expandHome(cfg.lock), ...argv] : argv, {
        timeoutSec: 360,
        env,
        closeStdin: true,
      })
      entry.fetch = done.code === 0 ? "완료" : entry.ops && done.code === LOCK_FAILED ? "잠금 실패" : `실패: ${done.stderr.trim().slice(0, 120) || done.message}`
    } else entry.fetch = "하지 않음"
    const result = surveyRepo(path, unreadable ? null : cwds, null, opts.checkPrs, opts.ghTimeout)
    if (!result) {
      repos.push({ ...entry, error: "기준 브랜치를 찾지 못했다" })
      continue
    }
    if (!entry.survey_only) {
      result.worktrees = result.worktrees.filter(reportWorktree)
      result.branches = result.branches.filter((b: Json) => b.class !== "유지" || b.pr_state === "error")
    }
    // 링크를 거쳐 적힌 워크트리는 지킬 경로가 거치는 자리와 글자가 다르다
    if (cfg.owned_paths) result.worktrees = result.worktrees.map((w: Json) => ({ ...w, real: realOf(w.path) }))
    repos.push({ ...entry, ...result, path: r.path, repo: path })
  }
  // 같은 uid 라도 다른 namespace(컨테이너 안)나 dumpable 이 꺼진 프로세스는 cwd 를 읽지 못한다. 이름을 보여 사람이 판단하게 한다
  const names = [...new Set(unreadableNames)].slice(0, 5).join(", ")
  return { cwd_check: unreadable ? `확인하지 못함(같은 사용자 프로세스 ${unreadable}개의 cwd 를 읽지 못함: ${names}. 컨테이너 안 프로세스일 수 있다)` : "완료", repos }
}

// ---------- 대화 기록 ----------

function sessionsSection(): Json {
  const rows = parsePs(run(["ps", "-axo", "pid=,ppid=,etime=,tty=,rss=,pcpu=,command="]) ?? "")
  const agents = rows
    .filter((r) => isAgent(r.command))
    .map((r) => {
      let cwd = "?"
      try {
        cwd = readlinkSync(sys(`/proc/${r.pid}/cwd`))
      } catch {
        cwd = "?"
      }
      return { ...r, cwd, old: r.hours >= AGENT_OLD_HOURS, protected: r.pid === process.pid || r.pid === process.ppid }
    })
  const logs = expandLogDirs(LOG_DIRS).map((dir) => {
    const [total, old] = dirSizes(dir, 30)
    return { dir, total, older_than_days: old }
  })
  const projects = claudeProjectsDir()
  const orphans = mtimeOf(projects) !== null ? findOrphanSessions(projects, (path) => write(2, `경고: 대화 기록을 읽지 못해 후보에서 뺀다: ${path}\n`)) : []
  // created 는 조사 시각(초)이다. delete_sessions.ts 가 이 시각으로 나이를 계산한다.
  return { agents, logs, log_age_days: 30, orphans: { base: projects, created: Date.now() / 1000, orphans } }
}

// ---------- Hermes ----------

export type HermesSession = { id: string; parent: string | null; source: string; activity: number }

// profile 의 state.db 를 읽기 전용으로 열어 세션 목록을 낸다
export function readHermesDb(path: string): HermesSession[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const cols = new Set((db.prepare("PRAGMA table_info(sessions)").all() as Json[]).map((c) => c.name))
    const activity = ["started_at", "ended_at", "last_activity_at"].filter((c) => cols.has(c))
    const rows = db.prepare(`SELECT id, parent_session_id, source, ${activity.join(", ")} FROM sessions`).all() as Json[]
    return rows.map((r) => ({ id: String(r.id), parent: r.parent_session_id ?? null, source: String(r.source ?? ""), activity: Math.max(...activity.map((c) => Number(r[c]) || 0)) }))
  } finally {
    db.close()
  }
}

// Hermes 데이터 폴더의 profile 과 state.db. 루트의 것은 default profile 이다
export function hermesDbs(data: string): { profile: string; db: string }[] {
  const out: { profile: string; db: string }[] = []
  if (isFile(`${data}/state.db`)) out.push({ profile: "default", db: `${data}/state.db` })
  let names: string[] = []
  try {
    names = readdirSync(`${data}/profiles`).sort()
  } catch {
    names = []
  }
  for (const n of names) if (isFile(`${data}/profiles/${n}/state.db`)) out.push({ profile: n, db: `${data}/profiles/${n}/state.db` })
  return out
}

// assistant 연결 세션 조회 명령의 출력에서 세션 id 를 모은다. NULL 과 빈 칸은 뺀다
export function parseLinked(text: string): string[] {
  return [...new Set(text.split(/\s+/).filter((t) => t && t !== "NULL"))].sort()
}

export function readLinked(argv: string[]): { ids: string[] } | { error: string } {
  const done = runText(argv, { timeoutSec: 120, closeStdin: true })
  if (done.failure || done.code !== 0) return { error: `assistant 연결 세션 조회 실패(종료 코드 ${done.code}): ${(done.stderr.trim() || done.message).slice(0, 200)}` }
  return { ids: parseLinked(done.stdout) }
}

export function hermesSnapshot(cfg: Json): Json {
  const data = expandHome(cfg.hermes.data)
  const profiles: Json[] = []
  for (const { profile, db } of hermesDbs(data)) {
    try {
      profiles.push({ profile, sessions: readHermesDb(db).map((s) => [s.id, s.parent, s.source, s.activity]) })
    } catch (error) {
      profiles.push({ profile, error: `세션 DB 를 읽지 못했다: ${(error as Error).message}` })
    }
  }
  const linked = readLinked(cfg.hermes.linked)
  return { profiles, ...("ids" in linked ? { linked: linked.ids } : { linked_error: linked.error }) }
}

// ---------- 공통 ----------

const section = (fn: () => any): any => {
  try {
    return fn()
  } catch (error) {
    return { error: (error as Error).message }
  }
}

export function main(argv: string[]): number {
  let values
  try {
    values = parseArgs({
      args: argv,
      options: {
        config: { type: "string" },
        "no-fetch": { type: "boolean" },
        "no-check-prs": { type: "boolean" },
        "only-images": { type: "boolean" },
        "only-owned": { type: "boolean" },
        "gh-timeout": { type: "string" },
        json: { type: "boolean" },
      },
    }).values
  } catch (error) {
    write(2, `usage: remote_survey.ts --config FILE [--no-fetch] [--no-check-prs] [--gh-timeout SEC]\n${(error as Error).message}\n`)
    return 2
  }
  if (!values.config) {
    write(2, "usage: remote_survey.ts --config FILE [--no-fetch] [--no-check-prs] [--gh-timeout SEC]\n")
    return 2
  }
  let cfg: Json
  try {
    cfg = JSON.parse(readFileSync(values.config, "utf8"))
  } catch (error) {
    write(2, `CONFIG 를 읽지 못했다: ${(error as Error).message}\n`)
    return 2
  }
  if (values["only-images"]) {
    write(1, `${JSON.stringify({ configured_refs: section(() => configuredSection(cfg)) })}\n`)
    return 0
  }
  if (values["only-owned"]) {
    write(1, `${JSON.stringify({ owned_links: section(() => ownedLinks(cfg)) })}\n`)
    return 0
  }
  const data: Json = { sessions: section(sessionsSection) }
  if (cfg.owned_paths) data.owned_links = section(() => ownedLinks(cfg))
  if (cfg.configured_images) data.configured_refs = section(() => configuredSection(cfg))
  if (cfg.backup) data.backups = section(() => backupsSection(cfg))
  if (cfg.repos)
    data.git = section(() => gitSection(cfg, { fetch: !values["no-fetch"], checkPrs: !values["no-check-prs"], ghTimeout: values["gh-timeout"] ? Number(values["gh-timeout"]) : DEFAULT_GH_TIMEOUT }))
  if (cfg.hermes) data.hermes = section(() => hermesSnapshot(cfg))
  write(1, `${JSON.stringify(data)}\n`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
