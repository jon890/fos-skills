// README 의 Mermaid 원본을 SVG 로 다시 그리는 명령(scripts/render-development-loop)의 명령 경계 테스트.
// 프로세스를 띄우지 않는다. main 에 임시 root 를 주어 부르고, scripts/lib/spawn.ts 의 useSpawn 으로 mmdc 를 가짜로 바꿔 끼운다.
// 가짜 mmdc 는 받은 인자와 입력 파일 내용을 기록하고 -o 파일을 만든다.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { captureOutput } from '../../modules/testkit/capture.ts'
import { tempDir } from '../../modules/testkit/temp.ts'
import { useSpawn } from '../lib/spawn.ts'
import { main } from './render-development-loop.ts'

const README = '# 제목\n\n```mermaid\nflowchart TD\n    A --> B\n```\n\n뒤 문단\n\n```mermaid\nflowchart LR\n    X\n```\n'

function write(root: string, path: string, text: string): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

type Call = { argv: string[]; input: string }

function fixture(t: { after(fn: () => void): void }, readme = README) {
  const root = tempDir('render-loop-', t)
  write(root, 'README.md', readme)
  write(root, 'docs/diagrams/development-loop.config.json', '{}\n')
  const mmdc = join(root, 'bin', 'mmdc')
  const log: Call[] = []
  // 가짜 mmdc 의 종료 코드. 0 이 아니면 -o 파일을 만들지 않는다
  let status = 0
  const spawn = (command: string, argv: string[]) => {
    assert.equal(command, mmdc)
    if (status !== 0) return { status, signal: null }
    log.push({ argv, input: readFileSync(argv[argv.indexOf('-i') + 1], 'utf8') })
    writeFileSync(argv[argv.indexOf('-o') + 1], '<svg/>')
    return { status: 0, signal: null }
  }
  const fail = (code: number) => void (status = code)
  return { root, mmdc, calls: () => [...log], spawn, fail }
}

// 명령을 부른다. cwd 는 상대 경로 인자를 읽는 폴더다(기본은 저장소 밖)
function render(f: ReturnType<typeof fixture>, args: string[], cwd = dirname(f.root)) {
  const previous = useSpawn(f.spawn as never)
  const savedCwd = process.cwd()
  process.chdir(cwd)
  try {
    const done = captureOutput(() => main(args, f.root))
    return { code: done.result, stdout: done.stdout, stderr: done.stderr }
  } finally {
    process.chdir(savedCwd)
    useSpawn(previous)
  }
}

describe('render-development-loop 명령', () => {
  test('첫 Mermaid 원본을 mmdc 에 넘기고 SVG 경로를 낸다', (t) => {
    const f = fixture(t)
    const done = render(f, ['--mmdc', f.mmdc])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, 'docs/images/development-loop.svg\n')
    assert.ok(existsSync(join(f.root, 'docs/images/development-loop.svg')))
    const [call, ...rest] = f.calls()
    assert.equal(rest.length, 0)
    assert.equal(call.input, 'flowchart TD\n    A --> B\n')
    const i = call.argv[1]
    assert.deepEqual(call.argv, ['-i', i, '-c', join(f.root, 'docs/diagrams/development-loop.config.json'), '-b', 'white', '--size', '1400', '-o', join(f.root, 'docs/images/development-loop.svg')])
    assert.ok(i.endsWith('/development-loop.mmd'))
  })

  test('--preview 와 --puppeteer-config 는 두 번째 호출과 -p 절대 경로로 넘긴다', (t) => {
    const f = fixture(t)
    write(f.root, 'p.json', '{}')
    mkdirSync(join(f.root, 'out'))
    const done = render(f, ['--mmdc', f.mmdc, '--puppeteer-config', 'p.json', '--preview', 'out/loop.png'], f.root)
    assert.equal(done.code, 0, done.stderr)
    const calls = f.calls()
    assert.equal(calls.length, 2)
    for (const call of calls) assert.deepEqual(call.argv.slice(8, 10), ['-p', join(f.root, 'p.json')])
    assert.equal(calls[0].argv.at(-1), join(f.root, 'docs/images/development-loop.svg'))
    assert.equal(calls[1].argv.at(-1), join(f.root, 'out/loop.png'))
  })

  test('긴 옵션의 고유 접두를 받는다', (t) => {
    const f = fixture(t)
    const done = render(f, [`--mm=${f.mmdc}`])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(f.calls().length, 1)
  })

  test('README 에 Mermaid 원본이 없으면 2 이고 mmdc 를 부르지 않는다', (t) => {
    const f = fixture(t, '# 제목\n\n본문\n')
    const done = render(f, ['--mmdc', f.mmdc])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /README 에 Mermaid 원본이 없다/)
    assert.equal(f.calls().length, 0)
  })

  test('모르는 옵션은 2 다', (t) => {
    const f = fixture(t)
    assert.equal(render(f, ['--nope']).code, 2)
    assert.equal(render(f, ['--mmdc']).code, 2)
  })

  test('mmdc 가 실패하면 1 이다', (t) => {
    const f = fixture(t)
    f.fail(3)
    assert.equal(render(f, ['--mmdc', f.mmdc]).code, 1)
  })
})
