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

// text 는 searchText 가 만든 글, command 는 원문이다
export type BashRule = { file: string; needs: (text: string, command: string) => boolean }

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
// 규칙은 닫히지 않은 명령 치환의 마지막 글자를 겹마다 하나씩 잘라 읽는다. 줄 끝에서는 뒤에 몇 글자가 더 붙은 낱말도 맞춘다
const CUT_WORD = new RegExp(`(?:${PROGRAMS}|${REMOTE_OPTIONS}).{0,6}$`, "m")

function needsCrossMac(text: string, command: string): boolean {
  if (CROSS_MAC.some((pattern) => pattern.test(text))) return true
  const opened = (command.match(/[$<>]\(|`/g) ?? []).length
  // 규칙은 명령 치환이 여섯 겹이면 확인할 수 없어 거절한다. 그때 여는 표시가 여섯 개 이상 있다
  return opened >= 6 || (opened > 0 && CUT_WORD.test(text))
}

export const BASH_RULES: readonly BashRule[] = [
  { file: "block-cross-mac.ts", needs: needsCrossMac },
  { file: "block-shared-pr-body.ts", needs: all(/gh/, /pr/, /create|new|edit/, /-[defw]*F|--body-file/) },
  { file: "block-background-wait.ts", needs: all(/wait/, /orch|ORCH|wait-important/, /&|nohup|setsid|disown/) },
  { file: "block-git-after-cd.ts", needs: all(/cd|pushd/, /git/, /merge|commit|push|reset|rebase/) },
  { file: "block-broken-commit-subject.ts", needs: all(/git/, /commit|push/) },
  { file: "block-worker-terminal-send.ts", needs: all(/orca/, /terminal/, /send/) },
  { file: "block-worker-done.ts", needs: all(/orca/, /orchestration/, /send/, /worker_done/) },
  { file: "block-approval-press.ts", needs: all(/approvals\.ts/, /press/, /node|tsx|bun|deno/) },
  { file: "require-spec-line.ts", needs: all(/worker-start/, /--spec|--task/) },
  { file: "block-review-cap-comment.ts", needs: all(/gh/, /comment/, /-[XfFb]|--(?:method|field|raw-field|input|body)/) },
  // 하위 명령은 변수로 올 수 있다. `worktree` 는 규칙도 글자 그대로 있을 때만 본다
  { file: "block-worktree-path.ts", needs: all(/worktree/, /add|move|\$/) },
  { file: "block-direct-merge.ts", needs: all(/gh/, /pr/, /merge/) },
]

// 원문, 따옴표와 역슬래시를 뺀 글 두 벌을 이어 낸다. 줄 잇기는 규칙마다 공백으로 바꾸거나 지우므로 둘 다 둔다
function searchText(command: string): string {
  const unquoted = (text: string) => text.replace(/\$(?=['"])|['"\\]/g, "")
  return [command, unquoted(command.replaceAll("\\\n", " ")), unquoted(command.replaceAll("\\\n", ""))].join("\n")
}

// 훅 입력 글에서 돌려야 할 규칙을 목록 순서대로 고른다. 평소 꼴의 Bash 입력이 아니면 판단을 규칙에 맡겨 모두 돌린다
export function matchingRules(input: string, rules: readonly BashRule[] = BASH_RULES): readonly BashRule[] {
  let command: unknown
  try {
    const data = JSON.parse(input) as { tool_name?: unknown; tool_input?: { command?: unknown } }
    if (data.tool_name === "Bash") command = data.tool_input?.command
  } catch {
    return rules
  }
  if (typeof command !== "string" || command === "" || command.length > LONG_COMMAND) return rules
  const original = command
  const text = searchText(original)
  return rules.filter((rule) => rule.needs(text, original))
}
