// PreToolUse(Bash) 규칙 목록과 규칙마다의 사전 확인. 진입점 bash-gate.ts 가 이 순서대로 본다.
//
// 새 Bash 규칙은 hooks.json 에 따로 등록하지 않고 여기에 한 줄 더한다. 따로 등록하면 명령마다 node 가 하나씩 더 뜬다.
//
// 사전 확인(needs):
//     이 명령이 그 규칙에 걸릴 수 있는지 낱말로만 본다. 거짓이면 규칙 파일을 읽지도 띄우지도 않는다.
//     원래 판정보다 넓거나 같아야 한다. 좁으면 막아야 할 명령을 놓친다. 규칙의 조건을 넓히면 여기도 함께 넓힌다.
//     헷갈리면 넓게 둔다. 잘못 참이 되면 규칙이 한 번 더 돌 뿐이고 판정은 달라지지 않는다.
//     따옴표나 역슬래시로 쪼갠 낱말(`g"h"`, `me\rge`)도 셸과 규칙은 한 낱말로 읽는다. 그래서 정규식은 searchText 가 만든 글에 댄다.
//     따옴표 안, 주석, heredoc 본문을 빼는 일은 규칙이 한다. 여기서는 빼지 않는다.

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { machineConfigPath } from "../../scripts/lib/machine/machine.ts"
import { FOLDER_RECORD, WORK_FOLDER_NAMES } from "../../scripts/lib/work-folder.ts"
import type { shortPolls } from "../block-gh-poll.ts"
import type { gatedCalls, settingsFor } from "../block-unapproved.ts"
import type { unqueuedHeavy } from "../block-unqueued-heavy.ts"
import type * as ApprovalCommand from "../../scripts/core/approval-command.ts"
import type * as ApprovalConfig from "./approval-config.ts"

// text 는 searchText 가 만든 글, command 는 원문, cwd 는 명령이 도는 폴더다.
// last 가 있는 규칙은 다른 규칙이 모두 통과시킨 뒤에 돈다. 통과시키면서 기록을 쓰는 규칙이라, 다른 규칙이 막을 명령에 쓰지 않게 한다.
//     그 규칙이 실패하거나 시간을 넘기면, last 가 참으로 답하는 명령(규칙이 켜진 폴더에서 돌거나 그리로 옮겨 가는 명령)은 통과 대신 거절한다
export type BashRule = { file: string; needs: (text: string, command: string, cwd: string) => boolean; last?: (command: string, cwd: string) => boolean }

// 이보다 긴 명령은 정규식이 예외로 끝날 수 있어 낱말을 보지 않고 모든 규칙에 넘긴다(예외를 거절로 바꾸는 규칙이 있다)
const LONG_COMMAND = 200_000

const all =
  (...patterns: RegExp[]) =>
  (text: string) =>
    patterns.every((pattern) => pattern.test(text))

// 두 맥 규칙이 보는 프로그램 이름과 원격 지정 옵션(변수로 부른 실행 파일과 `bash -c` 를 거친 것).
// 규칙이 리다이렉션을 공백으로 지우므로 앞뒤에 숫자와 기호가 붙은 것도 맞춘다(`2>&1ssh`, `--on2>&1`)
const PROGRAMS = "(?<![A-Za-z_])(?:orca|ssh|scp|sftp|rsync|mosh|curl|wget|nc|telnet)"
const REMOTE_OPTIONS = "--(?:on|environment|host|pairing-code)"
const CROSS_MAC = [
  new RegExp(`${PROGRAMS}(?![A-Za-z_/.-])`),
  new RegExp(`${REMOTE_OPTIONS}(?![A-Za-z_])`),
  // 대상과 정책을 바꾸는 변수
  /ORCA_ENVIRONMENT|ORCH_|CLAUDE_CODE_SESSION_ID/,
]
// 규칙은 닫히지 않은 명령 치환의 안을 글 끝까지 그대로 읽는다. 여기서는 규칙보다 넓게 골라야 하므로 줄 끝에서는 뒤에 몇 글자가 더 붙은 낱말도 맞춘다
const CUT_WORD = new RegExp(`(?:${PROGRAMS}|${REMOTE_OPTIONS}).{0,6}$`, "m")

function needsCrossMac(text: string, command: string): boolean {
  if (CROSS_MAC.some((pattern) => pattern.test(text))) return true
  const opened = (command.match(/[$<>]\(|`/g) ?? []).length
  // 규칙은 명령 치환이 여섯 겹이면 확인할 수 없어 거절한다. 그때 여는 표시가 여섯 개 이상 있다
  return opened >= 6 || (opened > 0 && CUT_WORD.test(text))
}

// 이 폴더가 속한 저장소의 설정 파일이 있을 수 있는 자리(작업 폴더의 두 이름). 저장소가 아니면 비어 있다.
// 모든 명령이 거치므로 모듈을 더 읽지 않고 `.git` 만 본다. 폴더 판단과 정확한 판정은 규칙이 한다
function configFilesOf(cwd: string): string[] {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const mark = join(dir, ".git")
    const stat = statSync(mark, { throwIfNoEntry: false })
    if (stat) {
      const common = stat.isDirectory()
        ? mark
        : resolve(
            dir,
            readFileSync(mark, "utf8")
              .replace(/^gitdir: /, "")
              .trim(),
          ).replace(/\/worktrees\/[^/]+$/, "")
      const folders = WORK_FOLDER_NAMES.map((name) => join(dirname(common), name))
      const present = (file: string) => {
        try {
          return lstatSync(file, { throwIfNoEntry: false }) !== undefined
        } catch (error) {
          // 옮긴 뒤 옛 폴더 자리에 표지 파일이 있다.
          if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false
          throw error
        }
      }
      const files = folders.map((folder) => join(folder, "config.json"))
      const found = files.filter(present)
      // 두 이름을 보는 사이에 되돌렸거나 아직 옮기는 중이면 정확한 경로 판단에 맡긴다.
      if (found.length > 1 || folders.some((folder) => present(join(folder, FOLDER_RECORD))) || (!found.length && files.some(present))) throw new Error("작업 폴더를 다시 확인한다")
      return found
    }
    if (dir === dirname(dir)) return []
  }
}

// 설정을 읽지 못하면 null 로 정확한 판정에 맡긴다
function requiredHere(cwd: string): RegExp[] | null {
  try {
    const [file] = configFilesOf(realpathSync(cwd))
    if (file === undefined) return []
    const { heavy } = JSON.parse(readFileSync(file, "utf8"))
    return (heavy?.require_slot ?? []).map((source: string) => new RegExp(source))
  } catch {
    return null
  }
}

// 따옴표, 치환, 괄호, 리다이렉션이 없는 명령. 연산자로만 나눠도 규칙과 같은 낱말이 나온다
const PLAIN = /^[^'"\\$`(){}<>#]*$/
// 이보다 긴 명령은 자리마다 정규식을 대는 데 훅의 제한 시간을 넘길 수 있어 규칙에 바로 맡긴다
const LONG_PIECES = 5_000

// 규칙이 정규식을 대는 글은 낱말 목록의 앞을 몇 개 뺀 것이다(대입, 제어문, nohup 같은 도구). 어느 자리부터 읽어도 맞지 않으면 걸릴 수 없다
function couldMatch(command: string, required: RegExp[]): boolean {
  if (command.length > LONG_PIECES || !PLAIN.test(command)) return true
  return command.split(/[;&|\n]/).some((piece) => {
    const words = piece.split(/[ \t\r]+/).filter(Boolean)
    return words.some((_, i) => required.some((pattern) => pattern.test(words.slice(i).join(" "))))
  })
}

// 무엇이 걸리는지 저장소 설정이 정해 낱말을 미리 적을 수 없다. 걸릴 수 있을 때만 규칙의 모듈을 읽어 판정을 그대로 부른다(파일만 읽고 자식을 띄우지 않는다).
// cd 는 다른 저장소의 설정을, ORCH_DIR 은 다른 자리의 설정을 볼 수 있어 규칙에 맡긴다
function needsUnqueuedHeavy(_text: string, command: string, cwd: string): boolean {
  if (!/cd|pushd/.test(command) && !process.env.ORCH_DIR) {
    const required = requiredHere(cwd)
    if (required && (required.length === 0 || !couldMatch(command, required))) return false
  }
  try {
    const rule = createRequire(import.meta.url)("../block-unqueued-heavy.ts") as { unqueuedHeavy: typeof unqueuedHeavy }
    return rule.unqueuedHeavy(command, cwd) !== null
  } catch {
    // 여기서 던지면 다른 규칙의 거절까지 사라진다. 실패를 따로 다루는 자식 프로세스에 맡긴다
    return true
  }
}

const GH_POLL = all(/gh/, /pr|run|api/, /watch|sleep/, /watch|for|while|until/)

// `gh` 와 `sleep` 이 든 명령은 흔하고 대부분 되풀이해 묻지 않는다. 낱말이 맞으면 규칙의 판정을 그대로 불러(자식을 띄우지 않는다) 걸릴 때만 규칙을 띄운다
function needsGhPoll(text: string, command: string, cwd: string): boolean {
  if (!GH_POLL(text)) return false
  try {
    const rule = createRequire(import.meta.url)("../block-gh-poll.ts") as { shortPolls: typeof shortPolls }
    return rule.shortPolls(command, cwd).length > 0
  } catch {
    return true
  }
}

// 머신과 저장소의 설정이 정한 꼴의 실행 파일 이름. 설정을 정확히 읽는 모듈은 작업 폴더 판단까지 불러와 40ms 넘게 걸리므로 파일만 본다.
// 읽지 못하거나 틀린 값이 있으면 null 이다. 그때는 규칙이 정확히 읽고 이유를 알린다
function approvalNames(cwd: string): string[] | null {
  if (process.env.ORCH_DIR) return null
  const folders = [cwd, process.env.CLAUDE_PROJECT_DIR ?? ""].filter(Boolean)
  const names: string[] = []
  for (const file of [machineConfigPath(), ...folders.flatMap((dir) => configFilesOf(realpathSync(dir)))]) {
    let approval: unknown
    try {
      approval = JSON.parse(readFileSync(file, "utf8"))?.approval
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (file === machineConfigPath() && (code === "ENOENT" || code === "ENOTDIR")) continue
      return null
    }
    if (approval === undefined) continue
    const { isOptionName, shapeWords } = createRequire(import.meta.url)("../../scripts/core/approval-command.ts") as typeof ApprovalCommand
    if (typeof approval !== "object" || approval === null || Array.isArray(approval)) return null
    const { commands = [], skip_options: skip = [], ...rest } = approval as Record<string, unknown>
    if (Object.keys(rest).length > 0 || !Array.isArray(commands) || !Array.isArray(skip) || !skip.every(isOptionName)) return null
    for (const command of commands) {
      const program = shapeWords(command)?.[0]
      if (program === undefined) return null
      names.push(program.slice(program.lastIndexOf("/") + 1))
    }
  }
  return names
}

// 어떤 명령인지 설정이 정한다. 설정에 있는 실행 파일의 이름이 명령에 없으면 끝낸다. cd 는 다른 저장소의 설정을 볼 수 있어 판정을 그대로 부른다
function needsUnapproved(text: string, command: string, cwd: string): boolean {
  try {
    if (!/cd|pushd/.test(command) && approvalNames(cwd)?.some((name) => text.includes(name)) === false) return false
    const rule = createRequire(import.meta.url)("../block-unapproved.ts") as { gatedCalls: typeof gatedCalls }
    const { calls, problems, cut } = rule.gatedCalls(command, cwd)
    return calls.length > 0 || problems.length > 0 || cut
  } catch {
    return true
  }
}

// 이 명령에 승인 확인이 켜져 있는가. 규칙이 명령을 고를 때 본 것과 같은 폴더를 본다. 다 보지 못했으면 켜진 것으로 본다
function approvalOn(command: string, cwd: string): boolean {
  const load = createRequire(import.meta.url)
  try {
    const { settings, cut } = (load("../block-unapproved.ts") as { settingsFor: typeof settingsFor }).settingsFor(command, cwd)
    return cut || settings.shapes.length > 0
  } catch {
    // 규칙 파일을 읽지 못하면 명령 안의 cd 는 따라가지 못한다
    const { approvalSettings, sessionDirs } = load("./approval-config.ts") as typeof ApprovalConfig
    try {
      return approvalSettings(sessionDirs(cwd)).shapes.length > 0
    } catch {
      return true
    }
  }
}

export const BASH_RULES: readonly BashRule[] = [
  { file: "block-cross-mac.ts", needs: needsCrossMac },
  { file: "block-shared-pr-body.ts", needs: all(/gh/, /pr/, /create|new|edit/, /-[defw]*F|--body-file/) },
  { file: "block-background-wait.ts", needs: all(/orchestration/, /check/, /--wait/, /&|nohup|setsid|disown/) },
  { file: "block-git-after-cd.ts", needs: all(/cd|pushd/, /git/, /merge|commit|push|reset|rebase/) },
  { file: "block-broken-commit-subject.ts", needs: all(/git/, /commit|push/) },
  { file: "block-worker-terminal-send.ts", needs: all(/orca|ORCA/, /terminal/, /send/) },
  { file: "block-worker-done.ts", needs: all(/orca/, /orchestration/, /send/, /worker_done/) },
  { file: "block-approval-press.ts", needs: all(/approvals\.ts/, /press/, /node|tsx|bun|deno/) },
  { file: "require-spec-line.ts", needs: all(/worker-start/, /--spec|--task/) },
  { file: "block-review-cap-comment.ts", needs: all(/gh/, /comment/, /-[XfFb]|--(?:method|field|raw-field|input|body)/) },
  // 하위 명령은 변수로 올 수 있다. `worktree` 는 규칙도 글자 그대로 있을 때만 본다
  { file: "block-worktree-path.ts", needs: all(/worktree/, /add|move|\$/) },
  { file: "block-direct-merge.ts", needs: all(/gh/, /pr/, /merge/) },
  { file: "block-unqueued-heavy.ts", needs: needsUnqueuedHeavy },
  { file: "block-kill-by-name.ts", needs: all(/pkill|killall/) },
  { file: "block-zsh-flags.ts", needs: (_text, command) => command.includes("${(") },
  { file: "block-tool-results.ts", needs: all(/tool-results/) },
  { file: "block-gh-poll.ts", needs: needsGhPoll },
  { file: "block-codex-exec.ts", needs: all(/codex/) },
  { file: "block-codex-wake.ts", needs: all(/orchestration/, /send|reply/) },
  { file: "block-unapproved.ts", needs: needsUnapproved, last: approvalOn },
]

// 원문, 따옴표와 역슬래시를 뺀 글 두 벌을 이어 낸다. 줄 잇기는 규칙마다 공백으로 바꾸거나 지우므로 둘 다 둔다
function searchText(command: string): string {
  const unquoted = (text: string) => text.replace(/\$(?=['"])|['"\\]/g, "")
  return [command, unquoted(command.replaceAll("\\\n", " ")), unquoted(command.replaceAll("\\\n", ""))].join("\n")
}

// 명령이 도는 폴더. 입력을 읽지 못하면 훅의 작업 폴더다
export function inputFolder(input: string): string {
  try {
    const { cwd } = JSON.parse(input) as { cwd?: unknown }
    if (typeof cwd === "string") return cwd
  } catch {
    // 아래의 폴더로 본다
  }
  return process.cwd()
}

// Bash 명령 글. 평소 꼴의 Bash 입력이 아니면 null 이다
export function inputCommand(input: string): string | null {
  try {
    const data = JSON.parse(input) as { tool_name?: unknown; tool_input?: { command?: unknown } }
    const command = data.tool_name === "Bash" ? data.tool_input?.command : null
    return typeof command === "string" ? command : null
  } catch {
    return null
  }
}

// 훅 입력 글에서 돌려야 할 규칙을 목록 순서대로 고른다. 평소 꼴의 Bash 입력이 아니면 판단을 규칙에 맡겨 모두 돌린다
export function matchingRules(input: string, rules: readonly BashRule[] = BASH_RULES): readonly BashRule[] {
  const command = inputCommand(input)
  if (command === null || command === "" || command.length > LONG_COMMAND) return rules
  const cwd = inputFolder(input)
  const text = searchText(command)
  return rules.filter((rule) => rule.needs(text, command, cwd))
}
