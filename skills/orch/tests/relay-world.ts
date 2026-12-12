// 질문 전달 테스트(relay-*.spec.ts, handoff-pull.spec.ts)가 함께 쓰는 준비 도구다. 두 맥 인계 준비(handoff-world.ts)의 handedOver 위에
// 원격 인스턴스(B, 사람 없는 인스턴스)와 맥(A)의 `orch relay` 명령, 가짜 worker 송신, 기록 읽기를 더한다. 실제 원격 인스턴스나 다른 맥으로 보내지 않는다.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readApprovals } from '../scripts/lib/approvals.ts'
import { readRelays, type RelayRecord } from '../scripts/lib/relay-records.ts'
import { BOARD, handedOver, rawBox, type Mac, type World } from './handoff-world.ts'

export const RELAY = fileURLToPath(new URL('../scripts/relay/orch-relay.ts', import.meta.url))
export const FAKE_SEND = fileURLToPath(new URL('./relay-fake-send.ts', import.meta.url))
export const DECISION = '결정: 캐시 만료 시간\n배경: 오래 두면 낡은 값을 보인다\n선택지:\n- 1시간: 자주 새로 읽는다\n- 1일: 덜 읽는다\n권장: 1시간. 값이 자주 바뀐다'

export type RelayWorld = World & { wtB: string; sendLog: string }

// A 가 B 로 넘기고 받기를 마친 상태. B 는 사람 없는 인스턴스이고 worker ctx_1 이 일한다. worker 송신은 가짜다
export function relayWorld(): RelayWorld {
  const w = handedOver()
  const sendLog = join(w.root, 'send-log.jsonl')
  for (const mac of [w.a, w.b]) Object.assign(mac.env, { SEND_TO_WORKER: FAKE_SEND, FAKE_SEND_LOG: sendLog })
  return { ...w, sendLog }
}

export const relay = (mac: Mac, ...args: string[]) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', RELAY, ...args, '--repo', mac.repo, '--board', mac.board], { cwd: mac.repo, env: mac.env, encoding: 'utf8' })
export const ask = (w: RelayWorld, body = DECISION, ...extra: string[]) => relay(w.b, 'ask', 'issue-7', '--kind', 'decision', '--question', body, '--dispatch', 'ctx_1', '--message', 'q_1', '--run', 'run_b', ...extra)
export const relays = (mac: Mac): RelayRecord[] => readRelays(mac.repo)
export const cards = (mac: Mac) => readApprovals(mac.repo).entries.filter((row) => row.id.startsWith('relay-'))
export const subjects = (w: World, prefix: string) => rawBox(w).messages.filter((m) => m.subject.startsWith(prefix))
export const sent = (w: RelayWorld): string[][] => existsSync(w.sendLog) ? readFileSync(w.sendLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]) : []
export const board = (mac: Mac, ...args: string[]) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BOARD, ...args, '--file', mac.board], { env: mac.env, encoding: 'utf8' })
export const DRIVER = fileURLToPath(new URL('./distribute-driver.ts', import.meta.url))
export const MIN = 60_000
// 상주 루프의 질문 전달 틱(relaySyncTick)을 지금부터 minutes 분 뒤의 시각으로 한 번 돌린다
export function relayTick(mac: Mac, run: string, minutes: number, opts: { offline?: boolean; env?: NodeJS.ProcessEnv } = {}): { notices: Array<{ kind: string; text: string }>; log: string[] } {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DRIVER, 'relay', mac.repo, run, String(Date.now() + minutes * MIN), ...(opts.offline ? ['offline'] : [])], { cwd: mac.repo, env: { ...mac.env, ...opts.env }, encoding: 'utf8' })
  if (done.status !== 0) throw new Error(`${done.stdout}${done.stderr}`)
  return JSON.parse(done.stdout)
}
export const idOf = (out: string) => /^RELAY-SENT (\S+) /m.exec(out)?.[1] ?? ''
