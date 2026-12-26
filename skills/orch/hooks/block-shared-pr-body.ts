// PreToolUse(Bash): gh pr create(new)/edit 에서 공유 임시 폴더 바로 아래의 본문 파일을 거부한다.
import { realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { commandStart, directRun, hookInvocation, mask, pieces, stripHeredocs } from "./shell-text.ts"

// `-R=a` 의 `=` 는 값의 글자로 읽는다. 따로 받으면 옵션마다 읽는 길이 둘이 되어 되풀이할 때 시간이 옵션마다 두 배가 된다
const REPO_OPTION = /(?:(?:--repo(?:=|\s+)|-R\s*)\S+\s+)*/
const PR_COMMAND = new RegExp(/^(?:\S*\/)?gh\s+/.source + REPO_OPTION.source + /pr\s+/.source + REPO_OPTION.source + /(?:create|new|edit)(?=\s|$)/.source)
// gh pr create 는 값을 받지 않는 -d, -e, -f, -w 를 -F 앞에 묶을 수 있다.
const BODY_FILE = /(?:^|\s)(?:--body-file(?:=|\s+)|-[defw]*F(?:=|\s+)?)([^\s()]+)/g
const CD = /^\s*cd\s+(?:--\s+)?(\S+)\s*$/

// 심볼릭 링크를 푼 폴더. 옵션과 cd 마다 같은 폴더를 다시 풀지 않게 훅 한 번 동안 기억한다
let folders = new Map<string, string>()

function canonical(directory: string): string {
  let known = folders.get(directory)
  if (known === undefined) {
    try {
      known = realpathSync(directory)
    } catch {
      known = resolve(directory)
    }
    folders.set(directory, known)
  }
  return known
}

function literalPath(argument: string): string | null {
  const root = tmpdir()
  const expand = (value: string) => value.replace(/^\$(?:\{TMPDIR\}|TMPDIR(?!\w))(?=\/|$)/, () => root)
  // "$TMPDIR/file" 과 "${TMPDIR}"/file 모두 받는다. 작은따옴표 안의 변수는 셸도 펼치지 않는다.
  const file = argument.replace(/^"([^"]*)"|^'([^']*)'|^[^'"]+/, (part, double, single) => single ?? expand(double ?? part))
  if (file === "-" || /[$`]/.test(file)) return null
  return file
}

function inSharedRoot(argument: string, cwd: string): boolean {
  const file = literalPath(argument)
  if (!file) return false
  const root = tmpdir()
  const parent = canonical(dirname(resolve(cwd, file)))
  return [root, "/tmp", "/var/tmp"].some((directory) => canonical(directory) === parent)
}

let moves = new Map<string, string>()

function changedDirectory(argument: string, cwd: string): string {
  const key = JSON.stringify([argument, cwd])
  const known = moves.get(key) ?? enteredDirectory(argument, cwd)
  moves.set(key, known)
  return known
}

function enteredDirectory(argument: string, cwd: string): string {
  const directory = literalPath(argument)
  if (!directory) return cwd
  try {
    const next = realpathSync(resolve(cwd, directory))
    return statSync(next).isDirectory() ? next : cwd
  } catch {
    return cwd
  }
}

function unsafeBody(command: string, cwd: string): boolean {
  folders = new Map()
  moves = new Map()
  const text = stripHeredocs(command)
  const masked = mask(text)
  const segments = pieces(masked)
  for (const [index, piece] of segments.entries()) {
    const { end } = piece
    let { start } = piece
    let segment = masked.slice(start, end)
    const cd = CD.exec(segment)
    if (cd) {
      const next = segments[index + 1]?.join
      if (next === "&&" || next === ";" || next === "\n") {
        const argumentStart = start + segment.indexOf(cd[1], cd[0].indexOf("cd") + 2)
        cwd = changedDirectory(text.slice(argumentStart, argumentStart + cd[1].length), cwd)
      }
      continue
    }
    start = commandStart(masked, piece)
    segment = masked.slice(start, end)
    const prefix = PR_COMMAND.exec(segment)
    if (!prefix) continue
    for (const match of segment.slice(prefix[0].length).matchAll(BODY_FILE)) {
      const argumentStart = start + prefix[0].length + match.index + match[0].length - match[1].length
      if (inSharedRoot(text.slice(argumentStart, argumentStart + match[1].length), cwd)) return true
    }
  }
  return false
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const invocation = hookInvocation(readInput?.())
  if (invocation && unsafeBody(invocation.command, invocation.cwd)) {
    const decision = {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "orch: 공유 임시 폴더 바로 아래에 둔 PR 본문은 다른 세션이 덮어쓸 수 있다. `orch paths tmp` 로 고유 폴더를 만들고 그 안의 파일을 --body-file 로 넘긴다.",
    }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  }
  return 0
}

if (directRun(import.meta)) main()
