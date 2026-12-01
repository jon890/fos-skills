// 틱과 그 틱이 기다리는 보드·정리 자식끼리 gh 전송 실패를 공유한다.
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunResult } from './proc.ts'

const ENV = 'ORCH_GH_TICK_FAILURE'
const tickFailure = new AsyncLocalStorage<string>()

export async function withGhTick<T>(action: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'orch-gh-tick-'))
  try {
    return await tickFailure.run(join(dir, 'offline'), action)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 기다리는 보드·정리 명령에만 넘긴다. 틱과 별도로 도는 머지 큐에는 넘기지 않는다.
export async function withGhTickChild<T>(action: () => Promise<T>): Promise<T> {
  const previous = process.env[ENV]
  const marker = tickFailure.getStore()
  if (marker === undefined) return action()
  process.env[ENV] = marker
  try {
    return await action()
  } finally {
    if (previous === undefined) delete process.env[ENV]
    else process.env[ENV] = previous
  }
}

function failureMarker(): string | undefined {
  return tickFailure.getStore() ?? process.env[ENV]
}

export function ghTickOffline(): boolean {
  const marker = failureMarker()
  return marker !== undefined && existsSync(marker)
}

export function rememberGhNetworkFailure(result: RunResult): void {
  const marker = failureMarker()
  if (!marker || result.code === 0) return
  const error = result.stderr || result.stdout
  // gh api 의 HTTP 상태와 gh pr 의 GraphQL 오류는 서버 응답이다.
  if (/\bHTTP(?:\/\d(?:\.\d)?)?\s+[1-5]\d{2}\b|^GraphQL:/im.test(error)) return
  const transport = /^error connecting to\s+\S+|(?:^|:\s+)(?:dial (?:tcp|udp)\b|proxyconnect tcp\b|lookup \S+.*(?:no such host|server misbehaving)|connect: (?:connection refused|no route to host|network is unreachable)|(?:i\/o|TLS handshake) timeout|context deadline exceeded\b|net\/http: request canceled.*Timeout|read tcp.*connection reset by peer)/im
  if (result.timedOut || transport.test(error)) {
    try { mkdirSync(marker) } catch { /* 이미 표시했거나 틱이 끝나 폴더가 사라졌다. */ }
  }
}
