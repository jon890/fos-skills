// bin/task-tool.ts 가 창에 업무 도구 이름과 설정 오류를 내는지 main 을 불러 본다. 프로세스를 띄우지 않는다
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../bin/task-tool.ts'
import { callTool } from './tool-io.ts'

test('창에 도구 이름과 설정 오류를 내고 repo 는 필수다', () => {
  const repo = mkdtempSync(join(tmpdir(), 'task-tool-'))
  const run = (args: string[]) => callTool(main, args, { env: { ORCH_DIR: join(repo, '.orch') } })
  try {
    mkdirSync(join(repo, '.orch'))
    assert.deepEqual(JSON.parse(run(['--repo', repo]).stdout), { name: null, error: null })
    writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ board: { task: { adapter: 'dooray', web_url: 'https://x.dooray.com', project: 'P' } } }))
    assert.deepEqual(JSON.parse(run(['--repo', repo]).stdout), { name: '두레이', error: null })
    writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ board: { task: { adapter: 'unknown' } } }))
    const invalid = run(['--repo', repo])
    assert.equal(invalid.code, 0)
    assert.match(JSON.parse(invalid.stdout).error, /board.task/)
    const usage = run([])
    assert.equal(usage.code, 2)
    assert.equal(usage.stderr, '사용법: task-tool.ts --repo <폴더>\n')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
