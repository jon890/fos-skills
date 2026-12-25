// PreToolUse(Bash) hook: 두 맥 경계를 넘는 orca 호출을 막는다. 판정은 scripts/lib/distribution/multi-mac-policy.ts 가 소유한다.
//
// 명령 글자 전체가 아니라 실제로 실행되는 호출만 본다. heredoc 본문, 따옴표 안 글자, 주석에 상대 맥 이름이 있어도
// 그것이 orca 의 원격 지정 인자나 ssh 같은 원격 셸의 인자가 아니면 막지 않는다(임시 훅이 문서 쓰기를 막던 문제).
// 교차 맥이 아닌 orca 호출과 orca 가 없는 명령은 정책 파일도 git 도 읽지 않고 통과한다.
//
// 판정 중 예외는 거부로 바꾼다. hook 이 죽으면 Claude Code 는 막지 않고 명령을 실행한다.
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.

import { shellJudge } from "../scripts/lib/distribution/multi-mac-policy.ts"
import { hookInvocation, liveHeredocBodies } from "./shell-text.ts"

function asHeredoc(body: string): string {
  // 본문에 없는 구분자. 본문에 든 가장 긴 `EOF___` 보다 하나 길다
  const longest = (body.match(/EOF_*/g) ?? []).reduce((most, word) => Math.max(most, word.length - "EOF".length), -1)
  const end = `EOF${"_".repeat(longest + 1)}`
  return `cat <<${end}\n${body}\n${end}`
}

function decide(command: string, cwd: string): string | null {
  try {
    // 정책이 읽지 못하는 꼴의 heredoc(한글 구분자, 한 줄에 둘)도 본문의 명령 치환은 실행된다. 정책이 읽는 꼴로 바꿔 하나씩 판정한다
    const bodies = liveHeredocBodies(command).filter((body) => /\$\(|`/.test(body))
    const judge = shellJudge({ cwd, agent: "claude" })
    for (const text of [command, ...bodies.map(asHeredoc)]) {
      const verdict = judge(text)
      if (!verdict.allow) return verdict.reason
    }
    return null
  } catch (err) {
    return `orch 두 맥 경계: 판정하다 예상 밖 오류가 났다: ${err instanceof Error ? err.message : String(err)}`
  }
}

// 훅 입력 JSON 을 받아 stdout 에 낼 글을 돌려준다. 통과면 빈 글이다. 테스트는 input 을 넘겨 같은 프로세스에서 부른다
export function hookOutput(input?: string): string {
  const hook = hookInvocation(input)
  const reason = hook === null ? null : decide(hook.command, hook.cwd)
  if (reason === null) return ""
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
  return JSON.stringify({ hookSpecificOutput: decision }) + "\n"
}

if (import.meta.main) {
  const out = hookOutput()
  if (out) process.stdout.write(out)
}
