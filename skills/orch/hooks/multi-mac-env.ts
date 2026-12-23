// SessionStart hook: 지금 버전의 orca 래퍼(scripts/lib/multi-mac/orca)만 Bash 의 PATH 맨 앞에 두고, 세션 작업 디렉터리를 ORCH_SESSION_CWD 로 적는다.
//
// Claude Code 는 SessionStart hook 이 CLAUDE_ENV_FILE 에 적은 export 줄을 이후 Bash 명령마다 먼저 읽는다.
// 그래서 하위 스크립트가 평소처럼 `orca` 를 불러도 래퍼가 multi-mac-policy 로 인자를 판정한다.
// 머신 정책이 없는 맥에도 둔다. PreToolUse 훅은 명령 글자만 보므로 펼친 뒤에야 보이는 원격 지정은 래퍼가 막는다.
// 래퍼는 교차 맥이 아닌 호출을 정책 파일을 읽지 않고 넘긴다.
// 이 hook 은 무엇이 실패해도 세션 시작을 막지 않는다.
//
// 세션을 띄운 폴더는 ORCH_SESSION_ROOT 로 따로 적는다. ORCH_SESSION_CWD 는 압축 때마다 그 순간의 작업 폴더로 바뀌어 /board 창의 기준 폴더로 쓸 수 없다.
//   값은 Claude Code 가 hook 에 주는 CLAUDE_PROJECT_DIR 이다. 다른 폴더로 cd 한 뒤의 압축, /clear, 재개에서도 띄운 폴더이고, 부모 세션이 넘긴 값은 Claude Code 가 덮는다(2026-12-20 실측).
//   ORCH_SESSION_ROOT_ID 에 이 세션의 id 를 함께 적는다. 이 hook 이 돌지 않은 하위 세션이 부모의 값을 물려받아도 id 가 달라 쓰지 않는다(lib/board/board-window.ts).
//   폴더나 id 를 모르면 물려받은 값을 지운다
// ORCH_SESSION_CWD 가 속한 저장소는 ORCH_SESSION_CWD_REPO 로 함께 적는다. 폴더가 지워진 뒤에는 어느 저장소였는지 알 수 없기 때문이다. 저장소 밖이면 빈 값이다

import { appendFileSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { markClaudeSession } from "../scripts/lib/machine/session-version.ts"
import { repoIdOf } from "../scripts/lib/multi-mac/session-repo.ts"

export const GUARD_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lib", "multi-mac")

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

// 래퍼 폴더의 꼴이다. 플러그인 버전마다 설치 경로가 달라 이 꼴로 다른 버전의 래퍼 폴더를 찾는다
export const GUARD_SUFFIX = "/skills/orch/scripts/lib/multi-mac"

// PATH 에서 모든 버전의 래퍼 폴더를 빼고 지금 버전 폴더 하나만 맨 앞에 둔다.
// 옛 세션과 resume 이 남긴 옛 버전 래퍼가 앞에 있으면 옛 래퍼가 옛 정책 파일 이름을 읽어 교차 맥 send 를 모두 막는다(2026-12-07 실측).
// bash 와 zsh 가 함께 읽으므로 낱말 나누기에 기대지 않고 POSIX 매개변수 확장으로 한 칸씩 자른다. 빈 칸(현재 폴더)은 버린다
export function envLines(cwd: string | null, dir = GUARD_DIR, start: SessionStart | null = null): string {
  const path =
    `__orch_rest="$PATH:"; __orch_keep=""\n` +
    `while [ -n "$__orch_rest" ]; do __orch_dir="\${__orch_rest%%:*}"; __orch_rest="\${__orch_rest#*:}"; ` +
    `case "$__orch_dir" in ''|*${GUARD_SUFFIX}|*${GUARD_SUFFIX}/) ;; *) __orch_keep="\${__orch_keep:+$__orch_keep:}$__orch_dir" ;; esac; done\n` +
    `export PATH=${quote(dir)}\${__orch_keep:+:$__orch_keep}; unset __orch_rest __orch_keep __orch_dir\n`
  const root = start ? `export ORCH_SESSION_ROOT=${quote(start.root)} ORCH_SESSION_ROOT_ID=${quote(start.id)}\n` : "unset ORCH_SESSION_ROOT ORCH_SESSION_ROOT_ID\n"
  return cwd ? `${path}${root}export ORCH_SESSION_CWD_REPO=${quote(repoIdOf(cwd) ?? "")}\nexport ORCH_SESSION_CWD=${quote(cwd)}\n` : `${path}${root}`
}

// 세션을 띄운 폴더와 그 세션의 id
export type SessionStart = { root: string; id: string }

function sessionStart(input: string, root: string | undefined): SessionStart | null {
  try {
    const id = (JSON.parse(input) as { session_id?: unknown }).session_id
    return root && typeof id === "string" && id ? { root, id } : null
  } catch {
    return null
  }
}

function sessionCwd(input: string): string | null {
  try {
    const data = JSON.parse(input) as { cwd?: unknown }
    return typeof data.cwd === "string" && data.cwd ? data.cwd : null
  } catch {
    return null
  }
}

// 훅 입력(stdin 의 JSON)을 받아 CLAUDE_ENV_FILE 에 줄을 더한다. 테스트는 input 을 넘겨 같은 프로세스에서 부른다
export function writeEnvFile(input?: string, target = process.env.CLAUDE_ENV_FILE, root = process.env.CLAUDE_PROJECT_DIR): void {
  try {
    if (!target) return
    const given = input ?? readStdin()
    appendFileSync(target, envLines(sessionCwd(given), GUARD_DIR, sessionStart(given, root)))
  } catch {
    // 적지 못하면 PreToolUse 훅만 남는다. multi-mac-check 가 FAIL 로 알린다
  }
}

function readStdin(): string {
  try {
    return readFileSync(0, "utf8")
  } catch {
    return ""
  }
}

if (import.meta.main) {
  writeEnvFile()
  await markClaudeSession({ fresh: true })
}
