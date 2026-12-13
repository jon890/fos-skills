// gate.ts 를 가짜 gh, git 으로 돌린다. merge-queue-run.ts 와 같은 함수 가짜를 쓴다.
// 리뷰 요청 댓글을 다는 사례(fb-rereview-rule.spec.ts 전부, queue-gate.spec.ts 의 재리뷰 요청 사례)만 쓴다.
// 나머지 머지 전 검사 테스트는 gate-memory-run.ts(메모리 모델)로 돈다. 댓글 쓰기가 GitHub 포트로 옮겨지는 PR2 에서 이 파일을 지운다.
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main } from '../../scripts/queue/gate.ts'
import { statefulRun } from './merge-queue-run.ts'

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2), statefulRun(process.env.MERGE_QUEUE_FAKE_GIT === '1')).then(
    (code) => { process.exitCode = code },
    (error) => { console.error(error); process.exitCode = 1 },
  )
}
