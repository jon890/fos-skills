import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { withRun } from '../lib/proc.ts'
import { cleanupDoctorTemp } from '../../tests/fixtures/doctor-temp-cleanup.ts'

// 남은 파일을 연 프로세스 조회(lsof)를 띄우지 않고 답한다. 부른 argv 를 남긴다
function fakeLsof(answer: { code: number; stdout: string; stderr: string }) {
  const argvs: string[][] = []
  const runner = (argv: string[]) => {
    argvs.push(argv)
    return { ...answer, timedOut: false }
  }
  return { argvs, within: <T>(action: () => T): T => withRun(runner, action) }
}

const notEmpty = () => Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' })

test('ENOTEMPTY 가 나면 남은 파일을 기록하고 최대 세 번 재시도한다', (t) => {
  const dir = tempDir('doctor-cleanup-', t)
  writeFileSync(join(dir, 'remaining.txt'), 'test')
  const stderr = t.mock.method(process.stderr, 'write', () => true)
  const remove = t.mock.fn<typeof rmSync>((target, options) => {
    if (options?.maxRetries === undefined) throw notEmpty()
    rmSync(target, options)
  })

  const lsof = fakeLsof({ code: 0, stdout: 'node 42 cwd DIR', stderr: '' })
  lsof.within(() => cleanupDoctorTemp(dir, remove))

  assert.equal(existsSync(dir), false)
  assert.deepEqual(lsof.argvs, [['lsof', '-nP', '+D', dir]])
  assert.deepEqual(
    remove.mock.calls.map((call) => call.arguments[1]?.maxRetries),
    [undefined, 2],
  )
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /남은 파일: \["remaining\.txt"\]/)
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /열린 파일을 가진 프로세스:\nnode 42 cwd DIR/)
})

test('재시도 후에도 지울 수 없으면 남은 파일을 다시 기록하고 삭제 오류를 던진다', (t) => {
  const dir = tempDir('doctor-cleanup-', t)
  const remaining = 'remaining-after-retry.txt'
  const stderr = t.mock.method(process.stderr, 'write', () => true)
  const failure = notEmpty()

  const lsof = fakeLsof({ code: 1, stdout: '', stderr: 'lsof: status error' })
  assert.throws(
    () =>
      lsof.within(() =>
        cleanupDoctorTemp(dir, (_target, options) => {
          if (options?.maxRetries !== undefined) writeFileSync(join(dir, remaining), 'test')
          throw failure
        }),
      ),
    (error) => error === failure,
  )

  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /재시도 전 ENOTEMPTY/)
  assert.match(String(stderr.mock.calls[1]?.arguments[0]), /재시도 후 실패.*\n남은 파일: \["remaining-after-retry\.txt"\]/)
  assert.match(String(stderr.mock.calls[1]?.arguments[0]), /조회하지 못했다 \(lsof: status error\)/)
})
