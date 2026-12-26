// 실행한 셸의 Orca, orch 변수와 에이전트 설정 폴더 변수를 지우고 홈을 임시 폴더로 바꾼다. 불러오는 것만으로 한 번 돈다.
// 실행기(scripts/run-tests.ts 의 testEnv)를 거치지 않고 Orca 터미널에서 `node --test <파일>` 로 돌려도 CI 와 같은 결과가 나온다.
//
// in-process.ts 와, 불러올 때 여기서 지우거나 바꾸는 변수를 넣는 도우미와 고정 입력은 이 파일을 맨 먼저 불러온다.
// 모듈은 한 번만 평가되고 불러온 쪽의 본문보다 먼저 돌므로, 테스트가 어떤 순서로 불러와도 지운 뒤에 값이 들어간다.
// 지우는 코드를 in-process.ts 에 두면 먼저 불러온 고정 입력의 ORCH_GH_CACHE=0 까지 지워, 테스트가 실제 홈의 GitHub 한도 기록을 덮는다.
// session-env.spec.ts 가 이 규칙을 검사한다
//
// 홈을 바꾸는 이유: 루프 틱은 홈의 대화 기록(~/.claude/projects)을 읽고 오래된 것을 지운다(loop/steps/session-reclaim.ts).
// ~/.cache/orch 의 머신 상태도 쓴다. 단계마다 변수를 따로 주면 새 단계가 빠지므로 홈을 통째로 바꾼다.
// 지금 HOME 이 실제 홈인지는 가리지 않는다. 다른 홈이 필요한 테스트는 불러온 뒤에 스스로 넣는다.
// 루프 진입점이나 기록 회수 단계를 불러오는 테스트가 이 파일도 불러오는지는 session-home.spec.ts 가 검사한다

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// scripts/run-tests.ts 의 SESSION_ENV 와 같은 목록이다. 실행기를 통째로 불러오지 않으려고 따로 두고, session-env.spec.ts 가 두 결과를 대조한다
const SESSION_ENV = /^(ORCA|ORCA_.*|ORCH_.*|HEAVY_LOCAL|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME)$/

export function clearSessionEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) if (SESSION_ENV.test(key)) delete env[key]
  env.ORCH_DASHBOARD_REPOS = ""
}

// 프로세스가 끝나면 지우는 빈 폴더를 홈으로 둔다. 자식 프로세스도 물려받는다
function useTempHome(env: NodeJS.ProcessEnv): void {
  const home = mkdtempSync(join(tmpdir(), "orch-test-home-"))
  process.on("exit", () => rmSync(home, { recursive: true, force: true }))
  env.HOME = home
  env.USERPROFILE = home
}

clearSessionEnv(process.env)
useTempHome(process.env)
