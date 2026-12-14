// 운영 main 을 import 해도 CLI 를 실행하지 않고, main 은 기존의 help 와 사용법 오류를 낸다.
// 프로세스를 띄우지 않는다. import 와 main 호출을 tests/helpers/in-process.ts 의 inProcess 안에서 돌려 출력과 종료 코드를 받는다.
// 모듈을 새로 평가하려고 import 주소에 테스트마다 다른 질의 문자열을 붙인다.
// 직접 실행할 때만 main 을 부르는 줄(import.meta.main 검사)은 node 가 맡는 동작으로 보고, import 해서 아무것도 내지 않는 쪽만 본다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inProcess } from '../helpers/in-process.ts'

type Entry = { main: (argv: string[]) => Promise<number>; reportError: (e: unknown) => void }

for (const entry of ['worker/launch-worker', 'doctor/orch-doctor']) {
  const url = new URL(`../../scripts/${entry}.ts`, import.meta.url)
  test(`${entry} import 는 출력과 종료 코드 변경이 없다`, async () => {
    let loaded: Entry | undefined
    const done = await inProcess(async () => {
      loaded = (await import(`${url.href}?import-only`)) as Entry
      return 0
    })
    assert.equal(typeof loaded?.main, 'function')
    assert.equal(typeof loaded?.reportError, 'function')
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, '')
    assert.equal(done.stderr, '')
    assert.deepEqual(done.spawned, [])
  })
  test(`${entry} main 의 help 와 사용법 오류`, async () => {
    const { main, reportError } = (await import(url.href)) as Entry
    for (const [arg, code] of [
      ['--help', 0],
      ['--unknown-option', 2],
    ] as const) {
      // 직접 실행 줄처럼 main 이 던진 오류는 reportError 가 종료 코드와 stderr 로 바꾼다
      const done = await inProcess(() =>
        main([arg]).catch((e: unknown) => {
          reportError(e)
          return Number(process.exitCode ?? 1)
        }),
      )
      assert.equal(done.code, code, done.stderr)
      assert.match(code ? done.stderr : done.stdout, /사용법:/)
    }
  })
}
