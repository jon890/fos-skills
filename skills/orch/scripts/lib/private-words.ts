// 공개 저장소에 비공개 낱말(사용자가 목록에 적은 운영 정보)이 들어가지 않게 찾는다. 스펙은 docs/features/merge/private-leak-guard/spec.md 다.
// worker 훅(githooks/dispatch.mjs), 머지 전 검사(lib/pr/merge-readiness.ts), doctor 가 이 파일 하나를 함께 쓴다.
// lib/launch/commit-check.ts 가 이 파일을 worker 워크트리의 훅 폴더에 복사해 그대로 실행하므로 Node 내장 모듈만 import 한다. schema 파일에서는 실행할 때 사라지는 타입만 가져온다.
//
// 목록: ~/.config/orch/private-words.txt(ORCH_PRIVATE_WORDS 가 있으면 그 경로. 테스트가 실제 목록과 떼어 놓는 자리다).
//     형식은 private-words.schema.ts 가 정한다.
// 장치 이름: 머신 정책(lib/distribution/multi-mac-policy.ts 의 machinePolicyFile 과 같은 자리)의 peers[].devices 도 낱말로 본다.
//     상대 맥 장치 이름은 회사 정보라 공개 저장소에 들어가면 안 되는데, 사용자 목록에 따로 적지 않아도 막으려는 것이다.
//     상대 맥 이름(peers[].names)은 일반 낱말일 수 있어 넣지 않는다. 정책이 없거나 깨졌으면 장치 이름 없이 목록만 본다.
//     multi-mac-policy.ts 가 이 파일을 import 하고 이 파일은 훅 폴더에서 혼자 돌아야 해서, 정책 파일을 여기서 직접 읽는다.
//     목록 줄 번호 자리(PrivateWord.line)에는 장치 이름의 순번을 음수로 둔다. 출력은 entryText 가 「머신 정책 장치 이름 N번째」 로 쓴다.
// 목록과 장치 이름이 모두 없으면 검사하지 않는다.
// 비교: 대소문자를 가리지 않는 부분 문자열이다. 경로나 컨테이너 이름이 더 긴 글 안에 든 것도 찾는다.
// 출력: 걸린 위치(파일과 줄, 커밋 메시지 줄, PR 본문 줄, 댓글 id)와 목록의 줄 번호만 쓴다. 걸린 값과 그 줄의 글은 쓰지 않는다.
//     파일 이름에 낱말이 든 경우 그 부분을 *** 로 가린다.
//
// 공개 여부(repoVisibility): 머신 폴더(ORCH_MACHINE_DIR, 없으면 ~/.cache/orch)의 repo-visibility.json 에 저장소(공통 git 폴더)마다 기억한다. 형식은 repo-visibility.schema.ts 가 정한다.
//     읽은 값은 VISIBILITY_TTL_MS, 읽지 못한 결과는 FAILED_TTL_MS 동안 다시 묻지 않는다. 읽지 못하면 unknown 이고 부르는 쪽이 공개로 보고 검사한다.
//     GitHub 한도 때문에 읽지 못했으면(limited) 전에 읽은 public 을 VISIBILITY_KEEP_MS 까지 이어 쓴다. private 은 이어 쓰지 않는다. 그사이 공개로 바뀌었으면 낱말 검사를 건너뛰게 되기 때문이다.
//     조회는 부르는 쪽이 넘긴다. 훅은 gh 를 직접 부르고(ghVisibility), 머지 전 검사와 doctor 는 lib/github/gh.ts 를 거친다.
//
// 명령줄(훅 폴더의 사본으로 dispatch.mjs 가 부른다):
//     node private-words.ts pre-commit          스테이징한 추가 줄과 생기거나 바뀌는 파일의 이름을 본다
//     node private-words.ts commit-msg <파일>   커밋 메시지를 본다. `git commit -v` 의 자르는 줄(>8) 아래는 보지 않는다
// 종료 코드: 0 통과(목록 없음, 비공개 저장소 포함), 1 낱말이 있어 커밋을 거절한다, 2 검사하지 못했다

import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Remembered, RepoVisibility, Visibility } from "./repo-visibility.schema.ts"

// git 실행. 테스트는 modules/kit/git-exec.ts 의 withGitExec 로 바꿔 끼운다. 이 파일은 훅이 사본으로 부르므로 그 모듈을 불러오지 않고 같은 열쇠의 자리를 읽는다
type GitExec = (args: string[], opts: { cwd?: string; maxBuffer?: number }) => { code: number; stdout: string; stderr: string }
const gitExecs = ((globalThis as unknown as Record<symbol, AsyncLocalStorage<GitExec> | undefined>)[Symbol.for("fos-skills.git-exec")] ??= new AsyncLocalStorage<GitExec>())

function gitExec(args: string[], opts: { cwd?: string; maxBuffer?: number } = {}): { code: number; stdout: string; stderr: string } {
  const injected = gitExecs.getStore()
  if (injected) return injected(args, opts)
  const done = spawnSync("git", args, { cwd: opts.cwd, maxBuffer: opts.maxBuffer, encoding: "utf8" })
  return { code: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" }
}

export const VISIBILITY_TTL_MS = 60 * 60 * 1000
export const FAILED_TTL_MS = 10 * 60 * 1000
// 한도 때문에 다시 읽지 못하는 동안 앞서 읽은 값을 쓰는 상한. 한도는 한 시간마다 풀리므로 몇 번 이어 바닥나도 넘기고,
// 비공개로 바꾼 것을 하루 안에는 알게 한다. 평소에는 VISIBILITY_TTL_MS 마다 다시 읽는다
export const VISIBILITY_KEEP_MS = 6 * 60 * 60 * 1000
const MAX_BUFFER = 256 * 1024 * 1024
const SCISSORS = /^# -+ >8 -+$/
// 거절 출력의 첫 줄. 훅 본체가 이 줄로 「낱말이 있다」 와 「검사기가 예외로 1 을 냈다」 를 구분한다
export const REFUSED_HEAD = "orch 커밋 검사: 비공개 낱말 목록("

export type { Visibility } from "./repo-visibility.schema.ts"
// 조회의 답. limited 는 GitHub 한도 때문에 읽지 못한 것이다
export type VisibilityAnswer = Visibility | "limited"
export type PrivateWord = { word: string; line: number }
// where 는 사람이 읽는 위치, entry 는 걸린 낱말의 목록 줄 번호다
export type Finding = { where: string; entry: number }

export function privateWordsPath(home?: string): string {
  if (home === undefined && process.env.ORCH_PRIVATE_WORDS) return process.env.ORCH_PRIVATE_WORDS
  return join(home ?? homedir(), ".config", "orch", "private-words.txt")
}

// 머신 정책 파일. 고르는 규칙은 multi-mac-policy.ts 의 machinePolicyFile 과 같다(ORCH_MULTI_MAC_POLICY, 새 이름, 옛 이름 순)
export function devicePolicyPath(home = userInfo().homedir): string {
  if (process.env.ORCH_MULTI_MAC_POLICY) return process.env.ORCH_MULTI_MAC_POLICY
  const dir = join(home, ".config", "orch")
  const file = join(dir, "peer-boundary.json")
  const old = join(dir, "multi-mac.json")
  return !existsSync(file) && existsSync(old) ? old : file
}

// 사용자 목록만 읽는다. 없거나 읽지 못하면 빈 목록이다. 「목록을 채웠는가」 를 보는 쪽(doctor)이 쓴다
export function readListedWords(file: string = privateWordsPath()): PrivateWord[] {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return []
  }
  const words: PrivateWord[] = []
  text.split(/\r?\n/).forEach((raw, index) => {
    const word = raw.trim()
    if (word && !word.startsWith("#")) words.push({ word: word.toLowerCase(), line: index + 1 })
  })
  return words
}

// 머신 정책의 상대 장치 이름. 정책이 없거나 읽지 못하면 빈 목록이다. line 은 -1, -2 처럼 음수 순번이다
export function readDeviceWords(file: string = devicePolicyPath()): PrivateWord[] {
  let data: unknown
  try {
    data = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return []
  }
  const peers = data && typeof data === "object" && Array.isArray((data as { peers?: unknown }).peers) ? (data as { peers: unknown[] }).peers : []
  const words: PrivateWord[] = []
  for (const peer of peers) {
    const devices = peer && typeof peer === "object" ? (peer as { devices?: unknown }).devices : undefined
    if (!Array.isArray(devices)) continue
    for (const device of devices) {
      if (typeof device === "string" && device.trim()) words.push({ word: device.trim().toLowerCase(), line: -(words.length + 1) })
    }
  }
  return words
}

// 검사에 쓰는 낱말. 사용자 목록 뒤에 머신 정책의 상대 장치 이름을 붙인다
export function readPrivateWords(file: string = privateWordsPath(), policy: string = devicePolicyPath()): PrivateWord[] {
  return [...readListedWords(file), ...readDeviceWords(policy)]
}

// 걸린 낱말의 자리. 양수는 목록 줄 번호, 음수는 머신 정책 장치 이름의 순번이다
export function entryText(entry: number): string {
  return entry > 0 ? `목록 ${entry}번째 줄` : `머신 정책 장치 이름 ${-entry}번째`
}

// 글 안에 든 첫 낱말의 목록 줄 번호. 없으면 null 이다
export function matchedEntry(text: string, words: PrivateWord[]): number | null {
  const lower = text.toLowerCase()
  for (const w of words) if (lower.includes(w.word)) return w.line
  return null
}

// 여러 줄 글에서 낱말이 든 줄마다 위치를 낸다. label 은 `커밋 메시지` 같은 글 이름이다
export function textFindings(text: string, words: PrivateWord[], label: string): Finding[] {
  const found: Finding[] = []
  text.split(/\r?\n/).forEach((line, index) => {
    const entry = matchedEntry(line, words)
    if (entry !== null) found.push({ where: `${label} ${index + 1}번째 줄`, entry })
  })
  return found
}

// 낱말이 든 부분을 *** 로 바꾼다. 위치를 알릴 파일 이름과, 머지 전 검사가 내보내는 줄을 마지막으로 가릴 때 쓴다.
// 원문을 소문자로 바꾸지 않고 i 플래그로 찾는다. 소문자로 바꾸면 길이가 달라지는 문자 뒤에서 위치가 어긋난다
export function mask(text: string, words: PrivateWord[]): string {
  let out = text
  for (const w of words) out = out.replace(new RegExp(w.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "***")
  return out
}

// PR 댓글 조회 결과의 줄. 한 줄에 [id, body] 하나다(--jq 의 @json). 줄을 읽지 못하면 null 이다
export function commentRows(stdout: string): Array<{ id: string; body: string }> | null {
  const rows: Array<{ id: string; body: string }> = []
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    try {
      const [id, body] = JSON.parse(line) as [unknown, unknown]
      rows.push({ id: String(id), body: typeof body === "string" ? body : "" })
    } catch {
      return null
    }
  }
  return rows
}

export function findingsText(found: Finding[]): string {
  return found.map((f) => `${f.where}(${entryText(f.entry)})`).join(", ")
}

// 커밋 메시지. 자르는 줄 아래(`git commit -v` 의 diff)는 커밋에 들어가지 않는다
export function messageFindings(message: string, words: PrivateWord[]): Finding[] {
  const lines = message.split(/\r?\n/)
  const cut = lines.findIndex((line) => SCISSORS.test(line))
  return textFindings((cut >= 0 ? lines.slice(0, cut) : lines).join("\n"), words, "커밋 메시지")
}

// git diff 머리의 경로. 따옴표로 감싼 경로는 C 꼴 탈출을 푼다
function diffPath(raw: string): string {
  if (!raw.startsWith('"')) return raw
  try {
    return JSON.parse(raw.replace(/\\([0-7]{3})/g, (_, oct: string) => `\\u00${Number.parseInt(oct, 8).toString(16).padStart(2, "0")}`)) as string
  } catch {
    return raw.slice(1, -1)
  }
}

// `git diff --cached -U0` 출력에서 더한 줄을 본다. 지운 줄은 보지 않는다
export function diffFindings(diff: string, words: PrivateWord[]): Finding[] {
  const found: Finding[] = []
  let file = ""
  let next = 0
  // 파일 머리(diff --git 부터 첫 @@ 까지)에서만 +++ 를 경로로 읽는다. 더한 줄이 `++ ` 로 시작해도 머리로 보지 않는다
  let header = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      header = true
      file = ""
      continue
    }
    if (header && line.startsWith("+++ ")) {
      const raw = line.slice(4)
      // 빈칸이 든 경로면 git 이 끝에 탭을 붙인다
      file = raw === "/dev/null" ? "" : diffPath(raw.replace(/\t$/, "")).replace(/^b\//, "")
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      header = false
      next = Number(hunk[1])
      continue
    }
    if (header || !file || !line.startsWith("+")) continue
    const entry = matchedEntry(line.slice(1), words)
    if (entry !== null) found.push({ where: `${mask(file, words)}:${next}`, entry })
    next += 1
  }
  return found
}

// 이번 커밋에 생기거나 바뀌는 파일의 이름. 바이너리 파일과 내용 없는 파일도 이름은 커밋에 남는다
export function nameFindings(names: string[], words: PrivateWord[]): Finding[] {
  const found: Finding[] = []
  for (const name of names) {
    const entry = matchedEntry(name, words)
    if (entry !== null) found.push({ where: `파일 이름 ${mask(name, words)}`, entry })
  }
  return found
}

export function stagedNames(cwd: string = process.cwd()): string[] | null {
  const done = gitExec(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=ACMT"], { cwd, maxBuffer: MAX_BUFFER })
  return done.code === 0 ? done.stdout.split("\0").filter(Boolean) : null
}

// --text 로 바이너리로 보이는 파일(NUL 이 든 텍스트, .gitattributes 의 -diff)도 줄로 본다. --no-textconv 로 변환 전 내용을 본다.
// 아주 큰 파일로 MAX_BUFFER 를 넘으면 읽지 못한 것이라 커밋을 거절한다(종료 코드 2)
export function stagedDiff(cwd: string = process.cwd()): string | null {
  const done = gitExec(["-c", "core.quotePath=false", "diff", "--cached", "-U0", "--text", "--no-textconv", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"], {
    cwd,
    maxBuffer: MAX_BUFFER,
  })
  return done.code === 0 ? done.stdout : null
}

function machineDir(): string {
  return process.env.ORCH_MACHINE_DIR || join(homedir(), ".cache", "orch")
}

function visibilityFile(): string {
  return join(machineDir(), "repo-visibility.json")
}

// 기억의 열쇠. 같은 저장소의 워크트리는 공통 git 폴더가 같다
export function repoKey(cwd: string): string | null {
  const done = gitExec(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd })
  if (done.code !== 0 || !done.stdout.trim()) return null
  try {
    return realpathSync(done.stdout.trim())
  } catch {
    return done.stdout.trim()
  }
}

// 객체가 아니면 빈 기억이다. 항목의 꼴은 repoVisibility 가 쓰기 전에 확인한다
function readRemembered(): RepoVisibility {
  try {
    const data = JSON.parse(readFileSync(visibilityFile(), "utf8")) as unknown
    return data && typeof data === "object" && !Array.isArray(data) ? (data as RepoVisibility) : {}
  } catch {
    return {}
  }
}

function remember(key: string, entry: Remembered): void {
  const file = visibilityFile()
  const data = readRemembered()
  data[key] = entry
  // 옆 파일에 쓴 뒤 rename 한다. 쓰지 못해도 다음 조회가 다시 물을 뿐이다
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // 기억하지 못해도 판정은 그대로다
  }
}

// gh 의 visibility 값. PUBLIC 만 공개, PRIVATE 와 INTERNAL 은 비공개, 그 밖은 읽지 못한 것이다
export function parseVisibility(value: unknown): Visibility {
  if (value === "PUBLIC") return "public"
  if (value === "PRIVATE" || value === "INTERNAL") return "private"
  return "unknown"
}

// `gh repo view` 의 결과. 한도 문구는 lib/github/gh-rate-limit.ts 의 rateLimitOutput 과 같다. 이 파일은 훅의 사본으로 돌아 그 모듈을 불러오지 못한다
export function visibilityAnswer(done: { status: number | null; stdout: string; stderr?: string | null }): VisibilityAnswer {
  if (done.status === 0) return parseVisibility(done.stdout.trim())
  return /\bsecondary rate limit\b|\bAPI rate limit (?:already )?exceeded\b|\bRATE_LIMITED\b|\bHTTP 429\b/i.test(done.stderr ?? "") ? "limited" : "unknown"
}

// 훅이 쓰는 조회. GH 환경 변수로 실행 파일을 바꾼다(lib/github/gh.ts 와 같다)
export function ghVisibility(cwd: string): VisibilityAnswer {
  const done = spawnSync(process.env.GH || "gh", ["repo", "view", "--json", "visibility", "--jq", ".visibility"], { cwd, encoding: "utf8", timeout: 20_000 })
  return visibilityAnswer(done)
}

// 공개 여부. 기억한 값이 기한 안이면 조회하지 않는다
export function repoVisibility(cwd: string, lookup: (cwd: string) => VisibilityAnswer = ghVisibility, now: number = Date.now()): Visibility {
  const key = repoKey(cwd)
  if (key === null) {
    const answer = lookup(cwd)
    return answer === "limited" ? "unknown" : answer
  }
  const known = readRemembered()[key]
  if (known && typeof known.at === "number" && ["public", "private", "unknown"].includes(known.visibility)) {
    const ttl = known.visibility === "unknown" ? FAILED_TTL_MS : VISIBILITY_TTL_MS
    if (now - known.at < ttl && now >= known.at) return known.visibility
  }
  // 전에 public 으로 읽은 시각. 상한이 지났으면 null 이다
  const readAt = known?.visibility === "public" && typeof known.at === "number" && now >= known.at && now - known.at < VISIBILITY_KEEP_MS ? known.at : null
  if (readAt !== null && typeof known.limitedAt === "number" && now >= known.limitedAt && now - known.limitedAt < FAILED_TTL_MS) return "public"
  const answer = lookup(cwd)
  if (answer === "limited" && readAt !== null) {
    remember(key, { visibility: "public", at: readAt, limitedAt: now })
    return "public"
  }
  const visibility = answer === "limited" ? "unknown" : answer
  remember(key, { visibility, at: now })
  return visibility
}

function say(text: string): void {
  process.stderr.write(`${text}\n`)
}

function refuse(found: Finding[]): number {
  const devices = found.some((f) => f.entry < 0) ? `이나 머신 정책(${devicePolicyPath()})의 상대 장치 이름` : ""
  say(`${REFUSED_HEAD}${privateWordsPath()})의 낱말${devices}이 있어 커밋하지 않았다. 값은 보이지 않는다.`)
  for (const f of found) say(`  ${f.where}(${entryText(f.entry)})`)
  say("그 낱말을 빼거나 일반 표현으로 바꿔 다시 스테이징한 뒤 커밋한다. --no-verify 로 넘기지 않는다.")
  return 1
}

// opts 는 테스트가 작업 폴더와 공개 여부 조회를 바꿔 끼우는 자리다. 명령줄은 지금 폴더와 gh 조회를 쓴다
export function main(argv: string[], opts: { cwd?: string; lookup?: (cwd: string) => VisibilityAnswer } = {}): number {
  const cwd = opts.cwd ?? process.cwd()
  const words = readPrivateWords()
  if (words.length === 0) return 0
  const [hook, file] = argv
  if (hook !== "pre-commit" && hook !== "commit-msg") {
    say("사용법: private-words.ts pre-commit | commit-msg <파일>")
    return 2
  }
  if (repoVisibility(cwd, opts.lookup) === "private") return 0
  if (hook === "pre-commit") {
    const names = stagedNames(cwd)
    const diff = stagedDiff(cwd)
    if (names === null || diff === null) {
      say("orch 커밋 검사: 스테이징한 변경을 읽지 못해 비공개 낱말을 확인하지 못했다")
      return 2
    }
    const found = [...nameFindings(names, words), ...diffFindings(diff, words)]
    return found.length > 0 ? refuse(found) : 0
  }
  let message: string
  try {
    message = readFileSync(file ?? "", "utf8")
  } catch {
    say("orch 커밋 검사: 커밋 메시지 파일을 읽지 못해 비공개 낱말을 확인하지 못했다")
    return 2
  }
  const found = messageFindings(message, words)
  return found.length > 0 ? refuse(found) : 0
}

// import.meta.main 은 Node 24.2 부터 있다. 그 전 버전에서 main 을 건너뛰고 0(통과)으로 끝나지 않게 경로도 비교한다
function isEntry(): boolean {
  if (import.meta.main) return true
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) process.exitCode = main(process.argv.slice(2))
