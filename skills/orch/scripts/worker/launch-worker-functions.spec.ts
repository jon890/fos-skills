import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from '../../../../modules/testkit/command.ts'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { runAsync, scriptCommand } from '../lib/proc.ts'
import { specLine } from '../spec/spec-line.ts'

test('판정 명령을 import해도 인자·출력·종료 코드·신호 처리기를 건드리지 않는다', () => {
  for (const name of ['spec/spec-line', 'spec/spec-lint']) {
    const url = new URL(`../../scripts/${name}.ts`, import.meta.url).href
    const done = runCommand([
      process.execPath,
      '--input-type=module',
      '-e',
      `
      process.argv.push('--invalid-import-option')
      process.exitCode = 7
      const signals = ['SIGTERM', 'SIGINT', 'SIGHUP']
      const counts = signals.map(signal => process.listenerCount(signal))
      const module = await import(${JSON.stringify(url)})
      if (typeof module.main !== 'function') throw new Error('main missing')
      if (signals.some((signal, index) => process.listenerCount(signal) !== counts[index])) throw new Error('signal handler installed')
      console.log('imported')
    `,
    ])
    assert.equal(done.code, 7)
    assert.equal(done.stdout, 'imported\n')
    assert.equal(done.stderr, '')
  }
})

test('launch-worker 가 부르는 specLine 함수의 결과가 spec-line CLI 의 출력, 종료 코드와 같다', async (t) => {
  const dir = tempDir('spec-line-same-', t)
  const allowed = join(dir, 'allowed.md')
  writeFileSync(allowed, '# 작업\n\n허락: push 와 PR 생성은 사용자가 허락했다.\n')
  const missing = join(dir, 'missing.md')
  writeFileSync(missing, '# 작업\n\n허락 줄이 없다\n')
  const script = fileURLToPath(new URL('../spec/spec-line.ts', import.meta.url))
  for (const spec of [allowed, missing, join(dir, 'none.md')]) {
    const cli = await runAsync(scriptCommand(script, [spec, '--require-permission']))
    const made = specLine(spec, true)
    const fromFunction = made.ok ? { code: 0, stdout: `${made.line}\n`, stderr: '' } : { code: made.code, stdout: '', stderr: `${made.message}\n` }
    assert.deepEqual(fromFunction, { code: cli.code, stdout: cli.stdout, stderr: cli.stderr }, spec)
  }
})

test('판정 명령은 심볼릭 링크로 직접 실행해도 CLI를 실행한다', (t) => {
  const dir = tempDir('spec-main-links-', t)
  for (const name of ['spec/spec-line', 'spec/spec-lint']) {
    const script = fileURLToPath(new URL(`../../scripts/${name}.ts`, import.meta.url))
    const link = join(dir, `${name.replaceAll('/', '-')}.ts`)
    symlinkSync(script, link)
    const done = runCommand(scriptCommand(link, ['--help']))
    assert.equal(done.code, 0)
    assert.match(done.stdout, /사용법:/)
    assert.equal(done.stderr, '')
  }
})
