// 틱과 그 틱이 기다리는 보드·정리 자식끼리 gh 전송 실패를 공유한다.
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunResult } from '../proc.ts'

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

const serverResponse = (text: string): boolean => /\bHTTP(?:\/\d(?:\.\d)?)?\s+[1-5]\d{2}\b|(?:^|:\s+)GraphQL:/im.test(text)

export function ghTransportError(text: string): boolean {
  return (
    !serverResponse(text) &&
    /(?:^|:\s+)(?:error connecting to\s+\S+|dial (?:tcp|udp)\b|proxyconnect tcp\b|lookup \S+.*(?:no such host|server misbehaving)|connect: (?:connection refused|no route to host|network is unreachable)|(?:i\/o|TLS handshake) timeout|context deadline exceeded\b|net\/http: request canceled.*Timeout|connection reset\b|read tcp.*connection reset by peer)/im.test(
      text,
    )
  )
}

export function ghTransportFailed(result: RunResult): boolean {
  const error = result.stderr || result.stdout
  return result.code !== 0 && (result.timedOut ? !serverResponse(error) : ghTransportError(error))
}

export type GhNetworkObservation = { host: string; failed: boolean }

export function ghNetworkObservations(): GhNetworkObservation[] {
  const marker = failureMarker()
  if (!marker) return []
  try {
    return readFileSync(`${marker}.jsonl`, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

export function recordGhNetworkResult(result: RunResult, host: string): void {
  const marker = failureMarker()
  if (!marker) return
  const error = result.stderr || result.stdout
  const failed = ghTransportFailed(result)
  if (failed) {
    try {
      mkdirSync(marker)
    } catch {
      /* 이미 표시했거나 틱이 끝나 폴더가 사라졌다. */
    }
  }
  if (failed || result.code === 0 || serverResponse(error)) {
    const observation: GhNetworkObservation = { host: host.toLowerCase(), failed }
    try {
      appendFileSync(`${marker}.jsonl`, JSON.stringify(observation) + '\n')
    } catch {
      /* 틱이 끝났다 */
    }
  }
}
