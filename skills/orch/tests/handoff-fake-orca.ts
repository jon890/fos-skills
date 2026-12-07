#!/usr/bin/env node
// 맥 사이 인계 테스트(handoff*.spec.ts)의 가짜 orca CLI. 두 맥이 함께 쓰는 우편함 파일로 send 와 inbox 만 흉내 낸다.
// FAKE_ORCA_BOX: 우편함 JSON({ next, messages: [{ id, to, from_handle, subject, body, sequence }] })
// FAKE_ORCA_ENV: 이 맥의 환경 이름(이 맥으로 온 메시지만 inbox 에 보인다), FAKE_ORCA_SELF: 이 맥 코디네이터 터미널 handle
// FAKE_ORCA_DEVICE: 이 맥의 장치 이름. 실제 Orca 처럼 다른 맥으로 보낸(--on) 메시지의 from_handle 을 `<handle> on <장치 이름>` 으로 적는다
// FAKE_ORCA_FAIL 이 있으면 send 가 실패한다. 다른 명령은 실패로 끝난다.

import { readFileSync, writeFileSync } from 'node:fs'

type Message = { id: string; to: string; from_handle: string; subject: string; body: string; sequence: number }

function option(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : undefined
}

function main(argv: string[]): number {
  const file = process.env.FAKE_ORCA_BOX!
  const box = JSON.parse(readFileSync(file, 'utf8')) as { next: number; messages: Message[] }
  const reply = (result: unknown) => { process.stdout.write(JSON.stringify({ ok: true, result }) + '\n'); return 0 }
  if (argv[0] === 'orchestration' && argv[1] === 'send') {
    if (process.env.FAKE_ORCA_FAIL) {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: 'unreachable', message: '상대 서버에 닿지 못했다' } }) + '\n')
      return 1
    }
    const id = `msg_${box.next}`
    box.messages.push({ id, to: option(argv, '--on')!, from_handle: `${process.env.FAKE_ORCA_SELF!} on ${process.env.FAKE_ORCA_DEVICE!}`, subject: option(argv, '--subject')!, body: option(argv, '--body')!, sequence: box.next++ })
    writeFileSync(file, JSON.stringify(box))
    return reply({ message: { id } })
  }
  if (argv[0] === 'orchestration' && argv[1] === 'inbox') return reply({ messages: box.messages.filter((m) => m.to === process.env.FAKE_ORCA_ENV) })
  process.stderr.write(`가짜 orca 가 모르는 명령: ${argv.join(' ')}\n`)
  return 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
