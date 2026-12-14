#!/usr/bin/env node
// 맥 사이 인계 테스트(handoff*.spec.ts)의 가짜 orca CLI. 두 맥이 함께 쓰는 우편함 파일로 send 와 inbox, worker-list, terminal close 를 흉내 낸다.
// FAKE_ORCA_BOX: 우편함 JSON({ next, messages: [{ id, to, target, from_handle, subject, body, sequence }], workers?: worker-list 행, closed?: 닫은 터미널 })
//   target 은 send 의 --to 다. workers 는 worker-list 가 돌려준다(행에 run 이 있으면 --run 이 같은 값일 때만 낸다). terminal close 는 닫은 handle 을 closed 에 더한다
// FAKE_ORCA_ENV: 이 맥의 환경 이름(이 맥으로 온 메시지만 inbox 에 보인다), FAKE_ORCA_SELF: 이 맥 코디네이터 터미널 handle
// FAKE_ORCA_DEVICE: 이 맥의 장치 이름. 실제 Orca 처럼 다른 맥으로 보낸(--on) 메시지의 from_handle 을 `<handle> on <장치 이름>` 으로 적는다
// FAKE_ORCA_FAIL 이 있으면 send 가, FAKE_ORCA_CLOSE_FAIL 이 있으면 terminal close 가 실패한다. 다른 명령은 실패로 끝난다.

import { readFileSync, writeFileSync } from 'node:fs'

type Message = { id: string; to: string; target?: string; from_handle: string; subject: string; body: string; sequence: number }

function option(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : undefined
}

export type FakeOrcaResult = { code: number; stdout: string; stderr: string }

// 실행 파일로 띄울 때와 분배 테스트의 진입점(distribute-driver.ts)이 같은 프로세스에서 부를 때 함께 쓴다
export function fakeOrca(argv: string[], env: NodeJS.ProcessEnv = process.env): FakeOrcaResult {
  let stdout = ''
  let stderr = ''
  const code = answer(
    argv,
    env,
    (text) => {
      stdout += text
    },
    (text) => {
      stderr += text
    },
  )
  return { code, stdout, stderr }
}

function answer(argv: string[], env: NodeJS.ProcessEnv, out: (text: string) => void, err: (text: string) => void): number {
  const file = env.FAKE_ORCA_BOX!
  const box = JSON.parse(readFileSync(file, 'utf8')) as { next: number; messages: Message[]; workers?: unknown[]; closed?: string[] }
  const reply = (result: unknown) => {
    out(JSON.stringify({ ok: true, result }) + '\n')
    return 0
  }
  if (argv[0] === 'orchestration' && argv[1] === 'send') {
    if (env.FAKE_ORCA_FAIL) {
      out(JSON.stringify({ ok: false, error: { code: 'unreachable', message: '상대 서버에 닿지 못했다' } }) + '\n')
      return 1
    }
    const id = `msg_${box.next}`
    box.messages.push({
      id,
      to: option(argv, '--on')!,
      target: option(argv, '--to'),
      from_handle: `${env.FAKE_ORCA_SELF!} on ${env.FAKE_ORCA_DEVICE!}`,
      subject: option(argv, '--subject')!,
      body: option(argv, '--body')!,
      sequence: box.next++,
    })
    writeFileSync(file, JSON.stringify(box))
    return reply({ message: { id } })
  }
  if (argv[0] === 'orchestration' && argv[1] === 'inbox') return reply({ messages: box.messages.filter((m) => m.to === env.FAKE_ORCA_ENV) })
  if (argv[0] === 'orchestration' && argv[1] === 'worker-list')
    return reply({
      workers: (box.workers ?? []).filter((row) => {
        const run = (row as { run?: string }).run
        const at = argv.indexOf('--run')
        return run === undefined || (at >= 0 && argv[at + 1] === run)
      }),
    })
  if (argv[0] === 'terminal' && argv[1] === 'close') {
    if (env.FAKE_ORCA_CLOSE_FAIL) {
      out(JSON.stringify({ ok: false, error: { code: 'busy', message: '터미널을 닫지 못했다' } }) + '\n')
      return 1
    }
    box.closed = [...(box.closed ?? []), option(argv, '--terminal')!]
    writeFileSync(file, JSON.stringify(box))
    return reply({ closed: true })
  }
  err(`가짜 orca 가 모르는 명령: ${argv.join(' ')}\n`)
  return 1
}

if (import.meta.main) {
  const done = fakeOrca(process.argv.slice(2))
  process.stdout.write(done.stdout)
  process.stderr.write(done.stderr)
  process.exitCode = done.code
}
