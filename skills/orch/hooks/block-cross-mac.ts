// PreToolUse(Bash) hook: 두 맥 경계를 넘는 orca 호출을 막는다. 판정은 scripts/lib/distribution/multi-mac-policy.ts 가 소유한다.
//
// 명령 글자 전체가 아니라 실제로 실행되는 호출만 본다. heredoc 본문, 따옴표 안 글자, 주석에 상대 맥 이름이 있어도
// 그것이 orca 의 원격 지정 인자나 ssh 같은 원격 셸의 인자가 아니면 막지 않는다(임시 훅이 문서 쓰기를 막던 문제).
// 교차 맥이 아닌 orca 호출과 orca 가 없는 명령은 정책 파일도 git 도 읽지 않고 통과한다.
//
// 판정 중 예외는 거부로 바꾼다. hook 이 죽으면 Claude Code 는 막지 않고 명령을 실행한다.
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.

import { judgeShell } from '../scripts/lib/distribution/multi-mac-policy.ts'
import { hookInvocation } from './shell-text.ts'

function decide(command: string, cwd: string): string | null {
  try {
    const verdict = judgeShell(command, { cwd, agent: 'claude' })
    return verdict.allow ? null : verdict.reason
  } catch (err) {
    return `orch 두 맥 경계: 판정하다 예상 밖 오류가 났다: ${err instanceof Error ? err.message : String(err)}`
  }
}

// 훅 입력 JSON 을 받아 stdout 에 낼 글을 돌려준다. 통과면 빈 글이다. 테스트는 input 을 넘겨 같은 프로세스에서 부른다
export function hookOutput(input?: string): string {
  const hook = hookInvocation(input)
  const reason = hook === null ? null : decide(hook.command, hook.cwd)
  if (reason === null) return ''
  const decision = { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }
  return JSON.stringify({ hookSpecificOutput: decision }) + '\n'
}

if (import.meta.main) {
  const out = hookOutput()
  if (out) process.stdout.write(out)
}
