#!/usr/bin/env node
// 질문 전달 테스트(relay-*.spec.ts)의 가짜 `orch worker send`(send-to-worker.ts). 인자를 FAKE_SEND_LOG 파일에 한 줄 JSON 으로 더하고
// FAKE_SEND_OUT 의 짧은 출력(기본 SENT)을 낸다. FAKE_SEND_CODE 가 있으면 그 종료 코드로 끝난다.
import { appendFileSync } from 'node:fs'

if (import.meta.main) {
  if (process.env.FAKE_SEND_LOG) appendFileSync(process.env.FAKE_SEND_LOG, JSON.stringify(process.argv.slice(2)) + '\n')
  process.stdout.write(`${process.env.FAKE_SEND_OUT ?? 'SENT'}\n`)
  process.exitCode = Number(process.env.FAKE_SEND_CODE ?? 0)
}
