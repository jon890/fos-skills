// board.ts 의 main(argv, io) 를 프로세스 안에서 불러 board-run.ts 의 run 과 같은 꼴로 결과를 돌려준다.
// 출력 꼴과 종료 코드를 보는 테스트가 프로세스를 띄우지 않게 하려는 것이다. board-run.ts 의 run 도 이 함수를 부른다
import { main } from '../bin/board.ts'
import type { Result } from './board-run.ts'

export function runIn(file: string, args: string[], env: Record<string, string> = {}, cwd = process.cwd()): Result {
  let stdout = '',
    stderr = ''
  const io = {
    stdout: (text: string) => {
      stdout += text
    },
    stderr: (text: string) => {
      stderr += text
    },
    env,
    cwd,
  }
  let code: number
  // 예상하지 못한 예외는 프로세스(import.meta.main 블록)와 같은 글과 종료 코드로 바꾼다
  try {
    code = main([...args, '--file', file], io)
  } catch (error) {
    stderr += `board.ts: ${(error as Error).message}\n`
    code = 1
  }
  return { code, stdout, stderr }
}
