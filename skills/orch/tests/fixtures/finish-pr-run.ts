// PR 마무리와 보드 동기화를 같은 프로세스에서 부른다. GitHub, git, Orca, 정리 명령과 저장소 핸들러는 가짜가 받는다.
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { readBoardOrEmpty } from '../../../../modules/work-board/store.ts'
import type { MemoryGit } from '../../../../modules/testkit/git-memory.ts'
import { main as syncBoard } from '../../scripts/board/board-sync.ts'
import { main as tidyBoard } from '../../scripts/board/board-tidy.ts'
import { boardWriteSeam } from '../../scripts/lib/board/board-file.ts'
import { opArgs } from '../../scripts/lib/board/board-ops.ts'
import type { RunResult } from '../../scripts/lib/proc.ts'
import { main } from '../../scripts/queue/finish-pr.ts'
import { replaceSleeps } from '../helpers/fake-waits.ts'
import { callIn } from '../helpers/queue-world.ts'
import type { Bins, HookFake } from '../helpers/queue-world.ts'
import { raceWrites } from './board-write-race.ts'
import type { RaceMode } from './board-write-race.ts'
import { withFinishGitHub } from './finish-github.ts'

const result = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false })

export function finishWorld(git: MemoryGit, orca: string, task: string, hooks: Record<string, HookFake>) {
  // 마무리의 폴링 간격과 머지, 배포, worker 완료 기한을 실제로 기다리지 않는다. 시계는 실제 시간에 쉬겠다고 한 만큼을 더하고 뒤의 호출에서도 되돌아가지 않는다.
  // 같은 파일의 테스트가 동시에 돌므로 전역은 inProcess 가 하나씩 돌리는 호출 안에서만 바꾼다
  const slept: number[] = []
  let skipped = 0
  const bins: Bins = {
    git: (argv, opts) => git.run(argv.slice(1), opts),
    orca,
    'task-cli': task,
    python3: (argv) => {
      const env = process.env
      assert.equal(argv[1], env.CLEANUP_SWEEP, argv.join(' '))
      const args = argv.slice(2)
      const repo = args[args.indexOf('--repo') + 1]
      const log = env.FAKE_LOG!
      appendFileSync(log, `sweep ${args.join(' ')}\n`)
      if (env.EXPECT_ROUTING === '1') {
        const row = JSON.parse(readFileSync(`${repo}/.orch/state/routing-log.jsonl`, 'utf8').split('\n')[0])
        assert.equal(row.outcome, 'merged')
        const { orca } = JSON.parse(readFileSync(env.FAKE_STATE!, 'utf8'))
        assert.ok(orca.workers.every((worker: { dispatchStatus: string }) => worker.dispatchStatus === 'completed'))
        appendFileSync(log, 'routing-before-cleanup\n')
      }
      const calls = readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('sweep ')).length
      if (env.FAKE_SWEEP_RERUN && calls === 1) writeFileSync(env.FAKE_SWEEP_RERUN, '')
      if (env.FAKE_SWEEP_REMOVES === '1' || (env.FAKE_SWEEP_REMOVES === '2' && calls >= 2)) {
        const removed = git.run(['worktree', 'remove', '--force', env.FAKE_WORKTREE!], { cwd: repo })
        const branch = git.run(['branch', '-D', env.FAKE_BRANCH!], { cwd: repo })
        // 마무리를 다시 돌 때는 이미 지운 워크트리와 브랜치를 한 번 더 지우려 할 수 있다.
        if (removed.code !== 0 || branch.code !== 0) return { ...result(), code: 1, stderr: removed.stderr + branch.stderr }
      }
      return result(env.FAKE_SWEEP_SAY ? env.FAKE_SWEEP_SAY.replace('<WT>', env.FAKE_WORKTREE!) + '\n' : '')
    },
  }
  return {
    // 마무리가 쉬겠다고 한 간격(ms)
    slept,
    finish: (argv: string[], env: NodeJS.ProcessEnv, entry: (args: string[]) => Promise<number> = main) =>
      callIn(async () => {
        const realNow = Date.now
        const restoreSleeps = replaceSleeps(
          () => realNow() + skipped,
          (ms) => {
            slept.push(ms)
            skipped += ms
          },
        )
        const previous = boardWriteSeam.before
        if (env.BOARD_RACE) raceWrites(env.BOARD_RACE as RaceMode, env.BOARD_RACE_LOG)
        else {
          boardWriteSeam.before = (file, plan) => {
            const planned = Array.isArray(plan) ? plan : plan(readBoardOrEmpty(file))
            for (const op of Array.isArray(planned) ? planned : []) appendFileSync(env.FAKE_LOG!, `board ${opArgs(op).join(' ')} --file ${file}\n`)
          }
        }
        try {
          return await withFinishGitHub(() => entry(argv))
        } finally {
          boardWriteSeam.before = previous
          restoreSleeps()
        }
      }, env, bins, { hooks }),
    syncBoard: (argv: string[], env: NodeJS.ProcessEnv) => callIn(() => withFinishGitHub(() => syncBoard(argv)), env, bins),
    tidyBoard: (argv: string[], env: NodeJS.ProcessEnv) => callIn(() => withFinishGitHub(() => tidyBoard(argv)), env, bins),
  }
}
