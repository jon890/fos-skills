// PreToolUse(Bash): commit 메시지와 push 전 미전송 커밋의 첫 줄만 검사한다.
// 글자 \n\n 과 코드로 시작하는 제목을 거부한다. 본문의 코드와 낱개 \n 은 허용한다.
// shell-text 로 인용·주석·heredoc 을 가려 명령을 찾고 원문에서 인자를 읽는다.
// 인용 구분자의 cat heredoc 은 본문을 읽고, 그 밖의 셸 확장·stdin 메시지는 건너뛴다.
// push 조회가 실패해도 통과한다.
// Git 조회 전체에 2초를 쓰며 eval 이나 셸 실행으로 인자를 풀지 않는다.

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { commandStart, directRun, folderMover, literalHeredocs, mask, pieces, stripHeredocs } from "./shell-text.ts"

function broken(message: string): boolean {
  const subject = message.split(/\r?\n/, 1)[0].trimStart()
  if (subject.includes("\\n\\n") || /^(?:cat\s+<<|EOF\s*$)/.test(subject)) return true
  if (!/^(?:python3?|gh)\s/.test(subject)) return false
  if (/[가-힣ㄱ-ㅎㅏ-ㅣ]/.test(subject)) return false
  // 도구 이름만으로는 코드가 아니다. 셸 문법, Python 파일, gh 의 하위 명령을 본다.
  return (
    /<<|\$\(|[|<>]|\s--?[A-Za-z]/.test(subject) ||
    /^python3?\s+\S+\.py(?:\s|$)/.test(subject) ||
    /^gh\s+(?:pr|issue|repo|auth|run|workflow|release|config)\s+[a-z][a-z-]*(?:\s|$)/.test(subject) ||
    /^gh\s+api\s+[A-Za-z0-9_./{}-]+(?:\s|$)/.test(subject)
  )
}

// 동적인 값은 제목 첫 줄의 글자 \n\n 만 읽는다. 단일 인용의 $ 와 역슬래시는 그대로다. $'...' 의 \n 은 셸이 실제 줄바꿈으로 바꾼다.
function words(text: string): (string | null)[] {
  return (text.match(/(?:\$'(?:\\[\s\S]|[^'\\])*'|[^\s()"'\\]|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+/g) ?? []).map((raw) => {
    let value = ""
    let dynamic = false
    for (const part of raw.matchAll(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])|\$'((?:\\[\s\S]|[^'\\])*)'|((?:[^'"\\$]|\$(?!'))+)/g)) {
      if (part[1] !== undefined) value += part[1]
      else if (part[4] !== undefined) value += part[4].replace(/\\([nt\\'"])/g, (_, ch) => (ch === "n" ? "\n" : ch === "t" ? "\t" : ch))
      else if (part[2] !== undefined) {
        if (/(?<!\\)[$`]/.test(part[2])) dynamic = true
        value += part[2].replace(/\\([$`"\\\n])/g, (_, ch) => (ch === "\n" ? "" : ch))
      } else if (part[3] !== undefined) value += part[3]
      else {
        if (/[$`]/.test(part[5])) dynamic = true
        value += part[5]
      }
    }
    if (dynamic && !value.split(/\r?\n/, 1)[0].includes("\\n\\n")) return null
    return value
  })
}

// git 을 한 번 부른다. args 는 git 뒤의 인자다. 시간을 넘기거나 띄우지 못하면 code 는 0 이 아니다. 테스트는 main 에 가짜를 넘긴다
export type GitRun = (args: string[], opts: { cwd: string; timeoutMs: number }) => { code: number; stdout: string }

const spawnGit: GitRun = (args, { cwd, timeoutMs }) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
  return { code: result.status ?? 1, stdout: result.stdout ?? "" }
}

// 훅 한 번의 git 실행과 마감 시각. main 이 부를 때마다 다시 정한다
let runGit: GitRun = spawnGit
let deadline = Date.now() + 2_000
let answers = new Map<string, string | null>()

function git(cwd: string, prefix: string[], args: string[]): string | null {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return null
  // `git push` 를 되풀이한 명령에서 같은 조회를 다시 띄우지 않는다
  const key = JSON.stringify([cwd, prefix, args])
  let answer = answers.get(key)
  if (answer === undefined) {
    const result = runGit([...prefix, ...args], { cwd, timeoutMs: remaining })
    answer = result.code === 0 ? result.stdout : null
    answers.set(key, answer)
  }
  return answer
}

// 삭제·태그 일괄 전송과 알 수 없는 옵션은 대상을 확정할 수 없어 검사하지 않는다.
function pushSources(args: (string | null)[]): string[] | null {
  const positional: string[] = []
  let options = true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === null) return null
    if (options && arg === "--") {
      options = false
      continue
    }
    if (options && arg.startsWith("-")) {
      if (["--delete", "-d", "--tags", "--all", "--mirror", "--follow-tags", "--prune"].includes(arg)) return null
      if (["-o", "--push-option", "--receive-pack", "--exec"].includes(arg)) {
        if (args[++i] == null) return null
        continue
      }
      if (/^(?:--push-option|--receive-pack|--exec)=/.test(arg)) continue
      if (
        /^--force-with-lease(?:=|$)/.test(arg) ||
        ["-u", "--set-upstream", "-f", "--force", "--atomic", "--dry-run", "-n", "--porcelain", "--verbose", "-v", "--quiet", "-q", "--no-verify", "--progress"].includes(arg)
      )
        continue
      return null
    }
    positional.push(arg)
  }
  const refspecs = positional.slice(1) // 첫 위치 인자는 원격 이름이나 URL 이다.
  if (!refspecs.length) return ["HEAD"]
  const sources: string[] = []
  for (const refspec of refspecs) {
    if (refspec === "tag" || /[*?[\]]/.test(refspec)) return null
    const [source, , extra] = refspec.replace(/^\+/, "").split(":")
    if (extra !== undefined || source.startsWith("-")) return null
    if (source) sources.push(source) // :branch 는 삭제라 커밋을 보내지 않는다.
  }
  return sources
}

function unpushedBroken(cwd: string, prefix: string[], sources: string[]): boolean {
  if (!sources.length) return false
  // merge/rebase 로 들어온 main 의 옛 제목도 어느 원격에 이미 있으면 검사에서 뺀다.
  const log = git(cwd, prefix, ["log", "--format=%H%x00%B%x00", ...sources, "--not", "--remotes", "--"])
  if (log === null) return false
  const fields = log.split("\0")
  for (let i = 1; i < fields.length; i += 2) if (broken(fields[i])) return true
  return false
}

function messageText(command: string): { text: string; literals: Map<string, string> } {
  const literals = new Map<string, string>()
  // -m 값 하나가 따옴표 구분자의 cat heredoc 이면 셸 확장 없이 메시지를 알 수 있다.
  // NUL 은 실제 셸 인자에 쓸 수 없어 임시 표지로 쓴다.
  const known = literalHeredocs(command, (body) => {
    const marker = `\0heredoc${literals.size}\0`
    literals.set(marker, body)
    return marker
  })
  return { text: stripHeredocs(known), literals }
}

const into = folderMover((from, dir) => resolve(from, dir))

function rejection(command: string, initialCwd: string): string | null {
  const { text, literals } = messageText(command)
  const masked = mask(text)
  let cwd: string | null = initialCwd
  for (const piece of pieces(masked)) {
    // 값이 변수인 대입(`X="$Y" git`)이나 `x=$(git` 도 지나야 그 뒤의 git 을 본다
    const start = commandStart(masked, piece)
    const args = words(text.slice(start, start + masked.slice(start, piece.end).trimEnd().length))
    // 환경 변수, command/env, 셸 제어문 앞부분만 벗긴다. echo 의 git 문구는 명령이 아니다.
    // 앞에서 하나씩 빼면 낱말마다 목록 전체를 옮긴다. 읽은 자리만 옮긴다
    let at = 0
    while (at < args.length && (/^[A-Za-z_]\w*=/.test(args[at] ?? "") || ["command", "env", "exec", "if", "then", "else", "!", "time"].includes(args[at] ?? ""))) at++
    if (args[at] === "cd" || args[at] === "pushd") {
      const target = args[at + 1] === "--" ? args[at + 2] : args[at + 1]
      cwd =
        cwd && target && !target.startsWith("-")
          ? into(
              cwd,
              target.replace(/^~(?=\/|$)/, () => homedir()),
            )
          : null
      continue
    }
    if (!/(?:^|\/)git$/.test(args[at++] ?? "")) continue
    const prefix: string[] = []
    let gitCwd = cwd
    while (args[at]?.startsWith("-")) {
      const flag = args[at++]!
      if (flag === "-C") {
        const dir = args[at++]
        gitCwd = gitCwd && dir !== null && dir !== undefined ? into(gitCwd, dir) : null
      } else if (flag === "-c" || flag === "--git-dir" || flag === "--work-tree") {
        const value = args[at++]
        if (value == null) {
          gitCwd = null
          break
        }
        prefix.push(flag, value)
      } else if (/^(?:--git-dir|--work-tree)=/.test(flag)) prefix.push(flag)
      else if (!/^(?:--no-pager|--paginate|-[pP]|--no-optional-locks)$/.test(flag)) {
        gitCwd = null
        break
      }
    }
    const action = args[at++]
    const sources = action === "push" ? pushSources(args.slice(at)) : null
    if (sources && gitCwd && unpushedBroken(gitCwd, prefix, sources)) {
      return "orch: 미전송 커밋의 제목에 글자 \\n\\n 이나 셸·파이썬 코드가 있다. " + "메시지를 파일로 쓰고 `git commit --amend -F <파일>` 이나 `git rebase` 로 고친 뒤 push 한다."
    }
    if (action !== "commit") continue
    for (let i = at; i < args.length; i++) {
      const flag = args[i]
      if (flag === "--") break
      if (["--author", "--date", "--cleanup", "--trailer", "--fixup", "--squash", "-C", "-c", "--reuse-message", "--reedit-message", "-t", "--template", "--pathspec-from-file"].includes(flag ?? "")) {
        i++ // 다른 옵션의 값에 든 -m 이나 -F 는 메시지 옵션이 아니다.
        continue
      }
      if (flag === "-m" || flag === "--message" || flag?.startsWith("--message=") || /^-[aAenqsv]*m/.test(flag ?? "")) {
        const attached = flag!.startsWith("--message=") ? flag!.slice(10) : /^-[aAenqsv]*m([\s\S]+)$/.exec(flag!)?.[1]
        const message = attached ?? args[i + 1]
        if (message != null && broken(literals.get(message) ?? message)) return commitReason
        break // 첫 -m 만 제목이다. 뒤 -m 은 본문이다.
      }
      if (flag === "-F" || flag === "--file" || flag?.startsWith("--file=") || flag?.startsWith("-F")) {
        const file = flag!.startsWith("--file=") ? flag!.slice(7) : flag === "-F" || flag === "--file" ? args[i + 1] : flag!.slice(2)
        if (file && file !== "-" && gitCwd) {
          try {
            if (broken(readFileSync(resolve(gitCwd, file), "utf8"))) return commitReason
          } catch {
            /* 실행 전 읽을 수 없는 파일은 건너뛴다 */
          }
        }
        break
      }
    }
  }
  return null
}

const commitReason = "orch: 커밋 제목에 글자 \\n\\n 이나 셸·파이썬 코드가 있다. 메시지를 파일로 쓰고 `git commit -F <파일>` 로 다시 한다. 본문의 코드 예시와 낱개 \\n 은 허용한다."

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을, gitRun 으로 가짜 git 을 넘겨 이 프로세스에서 부른다
export function main(readInput: () => string = () => readFileSync(0, "utf8"), gitRun: GitRun = spawnGit): number {
  runGit = gitRun
  answers = new Map()
  deadline = Date.now() + 2_000
  // cwd 는 Claude 가 넘긴 작업 폴더를 우선한다. hook 프로세스의 cwd 와 다를 수 있다.
  let reason: string | null = null
  try {
    const input = JSON.parse(readInput())
    if (input?.tool_name === "Bash" && typeof input.tool_input?.command === "string") {
      reason = rejection(input.tool_input.command, typeof input.cwd === "string" ? input.cwd : process.cwd())
    }
  } catch {
    /* 읽지 못한 입력이나 조회 오류는 호출을 막지 않는다 */
  }
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n")
  return 0
}

if (directRun(import.meta)) main()
