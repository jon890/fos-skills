// 보드 동기화의 고정 입력 사례. 같은 프로세스 갈래(golden-inproc.ts)로 돌아 gh() 호출 차례를 함께 남긴다.
// 상주 루프와 정리 사례는 golden-run.ts 의 loop/*, cleanup/* 다.
import type { Input } from './golden-run.ts'
import type { GoldenRule } from './golden-inproc.ts'

const json = (value: unknown) => JSON.stringify(value) + '\n'
const envelope = (result: unknown) => JSON.stringify({ ok: true, result }) + '\n'
const HEAD = 'a'.repeat(40)
const MERGE = 'd'.repeat(40)

// 보드 동기화 한 번. 항목의 PR 상태와 초안 여부, 배포 대상이면 머지 커밋과 배포 실행 목록, 마지막 PR 판정 조회를 지난다
function boardSync(gh: GoldenRule[], items: unknown[], config: unknown = {}): Input {
  return {
    script: 'board/board-sync.ts', args: ['--board', '<TMP>/repo/.omc/board.json', '--repo', '<TMP>/repo'],
    files: { 'repo/.omc/board.json': json({ items }), 'repo/.orch/config.json': json(config) },
    rules: { gh, orca: [{ stdout: envelope({ workers: [], messages: [], page: {}, scope: { source: 'all' } }) }], git: [{ args: ['--git-common-dir'], code: 128 }, { code: 0 }] }, inproc: true,
  }
}

export function loopCases(): Record<string, Input> {
  return {
    // 항목의 PR 이 머지됐다. 상태 조회 뒤 그 항목을 끝낸다
    'board-sync/merged': boardSync([
      { args: ['--json', 'state,isDraft'], stdout: json({ state: 'MERGED', isDraft: false }) },
      { args: ['--json', 'title,headRefName,headRefOid'], stdout: json({ title: 'example', headRefName: 'feat', headRefOid: HEAD }) },
      { args: ['--json', 'mergeCommit', '--jq', '.mergeCommit.oid'], stdout: `${MERGE}\n` },
      { args: ['run', 'list'], stdout: json([]) },
      { stdout: '[]\n' },
    ], [{ id: 'a', status: 'doing', pr: '#7', details: ['1. PR #7 머지'] }]),
    // PR 상태 조회가 실패하면 고치지 않는다
    'board-sync/view-fails': boardSync([{ code: 1, stderr: 'HTTP 502\n' }], [{ id: 'a', status: 'doing', pr: '#7', details: ['1. PR #7 머지'] }]),
    // 마지막 PR 판정 규칙이 있다. 머지한 PR 의 제목과 브랜치, 같은 업무의 열린 PR 과 머지된 PR 을 읽는다
    'board-sync/last-pr': boardSync([
      { args: ['--json', 'state,isDraft'], stdout: json({ state: 'MERGED', isDraft: false }) },
      { args: ['--json', 'title,headRefName,headRefOid'], stdout: json({ title: 'TASK-1 example', headRefName: 'feat', headRefOid: HEAD }) },
      { args: ['--state', 'open'], stdout: json([{ number: 8, title: 'TASK-1 next', headRefName: 'feat-2' }]) },
      { stdout: '[]\n' },
    ], [{ id: 'a', status: 'doing', pr: '#7', details: ['1. PR #7 머지'] }], { finish: { task_pattern: '(TASK-\\d+)' } }),
  }
}
