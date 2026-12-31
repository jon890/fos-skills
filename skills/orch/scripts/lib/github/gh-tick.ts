// 틱과 그 틱이 기다리는 보드·정리 자식끼리 gh 전송 실패와 틱 시작 시각을 공유한다.
// 틱 시작 시각(ghTickStart)은 캐시를 끈 열린 PR 목록 조회가 그 틱에 받은 공유 목록을 쓰게 한다(lib/github/gh-open-prs.ts 의 openPrSnapshotUse)
import { AsyncLocalStorage } from "node:async_hooks"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { RunResult } from "../proc.ts"

const ENV = "ORCH_GH_TICK_FAILURE"
const tickFailure = new AsyncLocalStorage<string>()
const observationsAt = new AsyncLocalStorage<string>()

export async function withGhTick<T>(action: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "orch-gh-tick-"))
  writeFileSync(join(dir, "start"), String(Date.now()))
  try {
    return await tickFailure.run(join(dir, "offline"), action)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 루프 안에서는 부모의 표시를 쓰고, 단독 실행에서만 새 표시를 만든다
export function withGhTickIfNeeded<T>(action: () => Promise<T>): Promise<T> {
  return failureMarker() === undefined ? withGhTick(action) : action()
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

export type GhHostTicks = {
  // 그 호스트의 저장소를 보는 자식에게 넘길 환경 변수
  env(host: string): Record<string, string>
  // 이 프로세스에서 그 호스트의 저장소를 볼 때 쓴다. action 이 도는 동안의 연결 실패는 그 호스트에만 표시하고 틱의 표시는 켜지도 보지도 않는다.
  // 본 연결 결과는 끝나고 틱의 기록에 옮긴다. 그래서 네트워크 알림이 가고, 같은 틱의 다음 ghHostTicks 가 실패한 호스트를 안다
  run<T>(host: string, action: () => Promise<T>): Promise<T>
  // 그 호스트에 이미 연결하지 못했는가
  offline(host: string): boolean
  close(): void
}

// 여러 저장소를 차례로 볼 때 호스트마다 표시를 따로 둔다. 한 호스트의 연결 실패가 다른 호스트의 저장소를 막지 않는다.
// 이번 틱이 이미 연결하지 못한 호스트는 처음부터 실패로 표시한다
export function ghHostTicks(): GhHostTicks {
  const root = mkdtempSync(join(tmpdir(), "orch-gh-hosts-"))
  const failed = new Set(ghNetworkObservations().flatMap((seen) => (seen.failed ? [seen.host] : [])))
  const markers = new Map<string, string>()
  const markerOf = (given: string): string => {
    const host = given.toLowerCase()
    let marker = markers.get(host)
    if (marker === undefined) {
      const dir = join(root, String(markers.size))
      mkdirSync(dir)
      writeFileSync(join(dir, "start"), String(Date.now()))
      marker = join(dir, "offline")
      if (failed.has(host)) mkdirSync(marker)
      markers.set(host, marker)
    }
    return marker
  }
  return {
    env: (host) => ({ [ENV]: markerOf(host) }),
    run: async (host, action) => {
      const tick = failureMarker()
      const marker = markerOf(host)
      try {
        return await tickFailure.run(marker, action)
      } finally {
        const seen = `${marker}.jsonl`
        if (tick !== undefined && existsSync(seen)) {
          try {
            appendFileSync(`${tick}.jsonl`, readFileSync(seen, "utf8"))
          } catch {
            /* 틱이 끝났다 */
          }
          rmSync(seen, { force: true })
        }
      }
    },
    offline: (host) => existsSync(markerOf(host)),
    close: () => rmSync(root, { recursive: true, force: true }),
  }
}

function failureMarker(): string | undefined {
  return tickFailure.getStore() ?? process.env[ENV]
}

// 보드처럼 한 틱 안에서 다른 호스트도 읽는 호출은 그 호스트의 실패만 따로 막는다.
export function withGhHostRead<T>(host: string, action: () => T): T {
  const tick = failureMarker()
  if (!tick) return action()
  return observationsAt.run(tick, () => tickFailure.run(`${tick}.host-${encodeURIComponent(host.toLowerCase())}`, action))
}

// 지금 틱이 시작한 시각(ms). 틱 밖이거나 틱이 끝나 폴더가 사라졌으면 undefined 다
export function ghTickStart(): number | undefined {
  const marker = failureMarker()
  if (marker === undefined) return undefined
  try {
    const start = Number(readFileSync(join(dirname(marker), "start"), "utf8"))
    return Number.isSafeInteger(start) && start > 0 ? start : undefined
  } catch {
    return undefined
  }
}

export function ghTickOffline(): boolean {
  const marker = failureMarker()
  return marker !== undefined && existsSync(marker)
}

const serverResponse = (text: string): boolean => /\bHTTP(?:\/\d(?:\.\d)?)?\s+[1-5]\d{2}\b|(?:^|:\s+)GraphQL:/im.test(text)

export function ghTransportError(text: string): boolean {
  return (
    !serverResponse(text) &&
    /(?:^|:\s+)(?:error connecting to\s+\S+|(?:curl: \(6\) )?Could not resolve host:\s+\S+|dial (?:tcp|udp)\b|proxyconnect tcp\b|lookup \S+.*(?:no such host|server misbehaving)|connect: (?:connection refused|no route to host|network is unreachable)|(?:i\/o|TLS handshake) timeout|context deadline exceeded\b|net\/http: request canceled.*Timeout|connection reset\b|read tcp.*connection reset by peer)/im.test(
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
    return readFileSync(`${marker}.jsonl`, "utf8")
      .trimEnd()
      .split("\n")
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
      appendFileSync(`${observationsAt.getStore() ?? marker}.jsonl`, JSON.stringify(observation) + "\n")
    } catch {
      /* 틱이 끝났다 */
    }
  }
}
