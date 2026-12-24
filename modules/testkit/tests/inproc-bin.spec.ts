// 가짜 실행 파일을 직접 평가해 종료 코드, 출력, 상태 파일을 확인한다.

import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { evalNodeBin, inprocRunner, isNodeBin } from "../inproc-bin.ts"

const dir = mkdtempSync(join(tmpdir(), "inproc-bin-"))
after(() => rmSync(dir, { recursive: true, force: true }))

function bin(name: string, body: string, shebang = "#!/usr/bin/env node"): string {
  const file = join(dir, name)
  writeFileSync(file, `${shebang}\n${body}`)
  chmodSync(file, 0o755)
  return file
}

const FAKE = bin(
  "fake",
  `const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, args.join(' ') + '\\n')
if (args[0] === 'fail') { fs.writeSync(2, 'boom\\n'); process.exit(4) }
if (args[0] === 'stdin') { fs.writeSync(1, fs.readFileSync(0, 'utf8').toUpperCase()); process.exit() }
if (args[0] === 'code') { process.stdout.write('set\\n'); process.exitCode = 6 }
else { fs.writeSync(1, JSON.stringify({ ok: true, who: process.env.WHO ?? null }) + '\\n'); process.exit(0) }
`,
)

describe("가짜 실행 파일 평가", () => {
  test("가짜의 정상 종료, 명시적 실패, exitCode 설정을 평가하고 호출을 기록한다", () => {
    const log = join(dir, "calls.log")
    const env = { FAKE_LOG: log, WHO: "w" }
    assert.deepEqual(evalNodeBin([FAKE, "ok"], { env }), { code: 0, stdout: '{"ok":true,"who":"w"}\n', stderr: "", timedOut: false })
    assert.deepEqual(evalNodeBin([FAKE, "fail"], { env }), { code: 4, stdout: "", stderr: "boom\n", timedOut: false })
    assert.deepEqual(evalNodeBin([FAKE, "code"], { env }), { code: 6, stdout: "set\n", stderr: "", timedOut: false })
    assert.equal(readFileSync(log, "utf8"), "ok\nfail\ncode\n")
  })

  test("env 의 undefined 값은 지우고, input 은 표준 입력으로 준다", () => {
    process.env.WHO = "parent"
    try {
      const log = join(dir, "env.log")
      assert.equal(evalNodeBin([FAKE, "ok"], { env: { FAKE_LOG: log, WHO: undefined } }).stdout, '{"ok":true,"who":null}\n')
      assert.equal(evalNodeBin([FAKE, "ok"], { env: { FAKE_LOG: log } }).stdout, '{"ok":true,"who":"parent"}\n')
      assert.equal(evalNodeBin([FAKE, "stdin"], { env: { FAKE_LOG: log }, input: "abc" }).stdout, "ABC")
      assert.equal(process.env.WHO, "parent", "평가가 이 프로세스의 환경을 바꾸지 않는다")
    } finally {
      delete process.env.WHO
    }
  })

  test("console 출력도 이 프로세스가 아니라 평가 결과의 stdout, stderr 로 모은다", () => {
    const talk = bin("talk", "console.log('value %d', 3); console.info({ ok: true }); console.warn('warn'); console.error('error')")
    assert.deepEqual(evalNodeBin([talk]), { code: 0, stdout: "value 3\n{ ok: true }\n", stderr: "warn\nerror\n", timedOut: false })
  })

  test("원본이 예외를 던지면 종료 코드 1 과 stderr 의 스택으로 낸다", () => {
    const broken = bin("broken", "throw new Error('깨진 가짜')")
    const got = evalNodeBin([broken])
    assert.equal(got.code, 1)
    assert.match(got.stderr, /깨진 가짜/)
  })

  test("process.exit 을 try/catch 나 finally 로 받는 가짜도 처음 종료 코드로 끝나고 뒤 출력을 내지 않는다", () => {
    const caught = bin("caught", "try { process.stdout.write('ok'); process.exit(0) } catch { process.stdout.write('caught'); process.exit(9) }")
    assert.deepEqual(evalNodeBin([caught]), { code: 0, stdout: "ok", stderr: "", timedOut: false })
    const swallowed = bin("swallowed", "try { process.exit(3) } catch {}\nprocess.stdout.write('after')\nthrow new Error('after')")
    assert.deepEqual(evalNodeBin([swallowed]), { code: 3, stdout: "", stderr: "", timedOut: false })
  })

  test("node shebang 만 가짜로 알아보고, 실행 함수는 목록 밖 명령을 원래 실행 함수로 넘긴다", () => {
    const shell = bin("shell", "echo hi", "#!/bin/sh")
    assert.equal(isNodeBin(FAKE), true)
    assert.equal(isNodeBin(bin("abs", "", `#!${process.execPath}`)), true)
    assert.equal(isNodeBin(shell), false)
    const passed: string[][] = []
    const run = inprocRunner([FAKE], (argv) => {
      passed.push(argv)
      return "fallback"
    })
    assert.equal(run([shell, "x"]), "fallback")
    assert.equal((run([FAKE, "ok"], { env: { FAKE_LOG: join(dir, "run.log") } }) as { code: number }).code, 0)
    assert.deepEqual(passed, [[shell, "x"]])
  })
})

describe("표준 입력 이벤트", () => {
  test("stdin 의 data 이벤트로 줄을 읽는 가짜는 평가가 끝난 뒤 input 을 한 번에 받고, 그 안의 exit 를 종료 코드로 낸다", () => {
    const server = bin(
      "line-server",
      `let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk
  for (const line of buf.split('\\n')) if (line === 'ping') { console.log('pong'); process.exit(3) }
})
process.stdin.on('end', () => { console.log('end'); process.exit(0) })
`,
    )
    assert.deepEqual(evalNodeBin([server], { input: "hello\nping\n" }), { code: 3, stdout: "pong\n", stderr: "", timedOut: false })
    assert.deepEqual(evalNodeBin([server], { input: "hello\n" }), { code: 0, stdout: "end\n", stderr: "", timedOut: false })
  })

  test("표준 입력이 비면 data 는 오지 않고 end 만 온다", () => {
    const counter = bin("counter", "let n = 0\nprocess.stdin.on('data', () => n++)\nprocess.stdin.on('end', () => console.log(n))")
    assert.equal(evalNodeBin([counter]).stdout, "0\n")
    assert.equal(evalNodeBin([counter], { input: "x" }).stdout, "1\n")
  })
})
