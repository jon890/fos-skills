// SessionStart: 이 터미널의 run-current 가 저장소의 등록 Run 인데 코디네이터 터미널이 비었거나 다른 죽은 터미널이면
// 다시 묶는 명령 한 줄을 세션 문맥에 넣는다. 자동으로 묶지 않는다. 다른 세션이 메인일 수 있다.
// 조회가 실패하거나 묶을 일이 없으면 아무것도 내지 않는다. 실패해도 세션 시작을 막지 않는다.
import { readFileSync } from 'node:fs'
import { mainCheckout } from '../scripts/lib/git.ts'
import { runUnboundNotice } from '../scripts/lib/main-guard.ts'

const LIMIT_MS = 3_000

function notice(cwd: string): string | null {
  let repo: string
  try { repo = mainCheckout(cwd) } catch { return null }
  return runUnboundNotice(repo, LIMIT_MS)
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8')) as { hook_event_name?: unknown; cwd?: unknown }
  if (input?.hook_event_name === 'SessionStart') {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd()
    const line = notice(cwd)
    if (line) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
      }) + '\n')
    }
  }
} catch {
  // 세션 시작을 막지 않는다
}
