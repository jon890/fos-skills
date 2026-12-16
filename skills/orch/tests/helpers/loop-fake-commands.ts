import * as fs from 'node:fs'

// 동기로 본문을 평가할 수 있는 루프의 가짜 명령을 고른다.
export const loopFakeCommands = {
  resolveCommand(argv: string[], env: NodeJS.ProcessEnv) {
    if (![env.GH, env.ORCA, env.PS].filter(Boolean).includes(argv[0])) return undefined
    if (argv[0] === env.ORCA && env.FAKE_DIR && fs.existsSync(`${env.FAKE_DIR}/orca.json`)) {
      try {
        const state = JSON.parse(fs.readFileSync(`${env.FAKE_DIR}/orca.json`, 'utf8'))
        if (state.sleep || state.slow_run_current) return undefined
      } catch {
        // 깨진 상태를 읽는 명령 자체가 오류를 보고하도록 실행 함수에 맡긴다.
        return undefined
      }
    }
    return argv[0]
  },
}
