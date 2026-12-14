// SessionStart hook: 지금 버전의 orca 래퍼(scripts/lib/multi-mac/orca)만 Bash 의 PATH 맨 앞에 두고, 세션 작업 디렉터리를 ORCH_SESSION_CWD 로 적는다.
//
// Claude Code 는 SessionStart hook 이 CLAUDE_ENV_FILE 에 적은 export 줄을 이후 Bash 명령마다 먼저 읽는다.
// 그래서 하위 스크립트가 평소처럼 `orca` 를 불러도 래퍼가 multi-mac-policy 로 인자를 판정한다.
// 머신 정책이 없는 맥에도 둔다. PreToolUse 훅은 명령 글자만 보므로 펼친 뒤에야 보이는 원격 지정은 래퍼가 막는다.
// 래퍼는 교차 맥이 아닌 호출을 정책 파일을 읽지 않고 넘긴다.
// 이 hook 은 무엇이 실패해도 세션 시작을 막지 않는다.

import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const GUARD_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'multi-mac')

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

// 래퍼 폴더의 꼴이다. 플러그인 버전마다 설치 경로가 달라 이 꼴로 다른 버전의 래퍼 폴더를 찾는다
export const GUARD_SUFFIX = '/skills/orch/scripts/lib/multi-mac'

// PATH 에서 모든 버전의 래퍼 폴더를 빼고 지금 버전 폴더 하나만 맨 앞에 둔다.
// 옛 세션과 resume 이 남긴 옛 버전 래퍼가 앞에 있으면 옛 래퍼가 옛 정책 파일 이름을 읽어 교차 맥 send 를 모두 막는다(2026-12-07 실측).
// bash 와 zsh 가 함께 읽으므로 낱말 나누기에 기대지 않고 POSIX 매개변수 확장으로 한 칸씩 자른다. 빈 칸(현재 폴더)은 버린다
export function envLines(cwd: string | null, dir = GUARD_DIR): string {
  const path =
    `__orch_rest="$PATH:"; __orch_keep=""\n` +
    `while [ -n "$__orch_rest" ]; do __orch_dir="\${__orch_rest%%:*}"; __orch_rest="\${__orch_rest#*:}"; ` +
    `case "$__orch_dir" in ''|*${GUARD_SUFFIX}|*${GUARD_SUFFIX}/) ;; *) __orch_keep="\${__orch_keep:+$__orch_keep:}$__orch_dir" ;; esac; done\n` +
    `export PATH=${quote(dir)}\${__orch_keep:+:$__orch_keep}; unset __orch_rest __orch_keep __orch_dir\n`
  return cwd ? `${path}export ORCH_SESSION_CWD=${quote(cwd)}\n` : path
}

function sessionCwd(input: string): string | null {
  try {
    const data = JSON.parse(input) as { cwd?: unknown }
    return typeof data.cwd === 'string' && data.cwd ? data.cwd : null
  } catch {
    return null
  }
}

// 훅 입력(stdin 의 JSON)을 받아 CLAUDE_ENV_FILE 에 줄을 더한다. 테스트는 input 을 넘겨 같은 프로세스에서 부른다
export function writeEnvFile(input?: string, target = process.env.CLAUDE_ENV_FILE): void {
  try {
    if (target) appendFileSync(target, envLines(sessionCwd(input ?? readStdin())))
  } catch {
    // 적지 못하면 PreToolUse 훅만 남는다. multi-mac-check 가 FAIL 로 알린다
  }
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

if (import.meta.main) writeEnvFile()
