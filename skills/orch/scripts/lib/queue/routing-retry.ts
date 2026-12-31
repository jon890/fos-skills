// 이력 저장은 이력 잠금 다음에 회차 잠금을 잡는다. 시작과 실패 기록은 회차 잠금만 잡는다.
import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { isObject } from "../../core/json.ts"
import { jsonOf, saveText } from "../fs.ts"
import { peek, withOwnerLock } from "../owner-lock.ts"
import { alive } from "../process.ts"
import { stateFile } from "../state-layout.ts"
import { rerunFile } from "./finish-claim.ts"
import { markFinishStarted } from "./finish-marks.ts"
import type { Claim } from "./pr-claim.ts"
import { parseRoutingRetry, startTime, type RoutingProof, type RoutingRetry, type RoutingRound } from "./routing-retry.schema.ts"
export type { RoutingProof, RoutingRetry, RoutingRound } from "./routing-retry.schema.ts"

export const routingRetryFile = (repo: string, pr: number) => stateFile(repo, "routing-retry", `${pr}.json`)

export function withRoutingRound<T>(repo: string, pr: number, fn: () => T): T {
  return withOwnerLock(stateFile(repo, "routing-retry", `${pr}.lock`), fn, { waitMs: 0 })
}

// 훼손된 실패 정보와 별개로 시작 시각은 보호한다. 읽지 못하면 시각을 확정할 수 없다.
export function routingStart(repo: string, pr: number): number | undefined {
  try {
    const mark = stateFile(repo, "finish-started", String(pr)).read((file) => lstatSync(file, { throwIfNoEntry: false }))
    const file = routingRetryFile(repo, pr)
    if (!file.read((path) => lstatSync(path, { throwIfNoEntry: false }))) return mark && !mark.isFile() ? Infinity : mark?.mtimeMs
    return Math.max(mark?.isFile() ? mark.mtimeMs : 0, startTime(jsonOf(file)))
  } catch {
    return Infinity
  }
}

function requests(dir: string, pr: number): string[] {
  try {
    return readdirSync(dir).filter((name) => name === String(pr) || name.startsWith(`${pr}.`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

export function routingPending(repo: string, pr: number): boolean {
  try {
    return stateFile(repo, "finish-rerun").read((dir) => requests(dir, pr).length > 0)
  } catch {
    return true
  }
}

export function currentRound(repo: string, pr: number): string | undefined {
  const value = jsonOf(routingRetryFile(repo, pr))
  return isObject(value) && value.pr === pr && typeof value.round === "string" ? value.round : undefined
}

export function routingRetry(repo: string, pr: number): RoutingRetry | null {
  if (routingPending(repo, pr)) return null
  return parseRoutingRetry(jsonOf(routingRetryFile(repo, pr)), pr)
}

export function sameRetry(repo: string, expected: RoutingRetry): boolean {
  return isDeepStrictEqual(routingRetry(repo, expected.pr), expected)
}

function startOnly({ pr, startedAt, round }: RoutingRound): RoutingRound {
  return { pr, startedAt, round }
}

function store(repo: string, value: RoutingRound): void {
  saveText(routingRetryFile(repo, value.pr), JSON.stringify(value) + "\n")
}

// 이력 잠금과 회차 잠금을 쥔 쪽이 같은 회차의 머지 줄을 확인한 뒤 호출한다.
export function clearRetry(repo: string, expected: RoutingRetry): void {
  if (sameRetry(repo, expected)) store(repo, startOnly(expected))
}

export function saveRetry(repo: string, proof: RoutingProof): void {
  const pr = proof.pr
  const candidate = parseRoutingRetry({ ...proof, rateLimited: true }, pr)
  if (!candidate) return
  withRoutingRound(repo, pr, () => {
    if (!routingPending(repo, pr) && isDeepStrictEqual(jsonOf(routingRetryFile(repo, pr)), startOnly(proof))) store(repo, candidate)
  })
}

export function routingProof(round: RoutingRound | null, claim: Claim | null, url: string | null, merge: string, dispatch: string | null): RoutingProof | undefined {
  if (!round || !claim || !url || !dispatch) return
  const match = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(url)
  if (!match || match[3] !== String(round.pr)) return
  try {
    if (claim.file.read((file) => peek(file)?.owner) !== claim.owner) return
  } catch {
    return
  }
  return { ...round, host: match[1], slug: match[2], merge, dispatch, ended: true }
}

function removeIfPresent(file: string): void {
  try {
    unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

// 최초와 직접 실행은 호출별 표시를 둔다. 다시 돌기는 이미 들어온 요청을 성공할 때까지 그대로 둔다.
export function startRoutingRound(repo: string, pr: number, mode: "queue" | "direct" | "rerun", request: string): RoutingRound | null {
  const marker = `${pr}.start-${process.pid}-${request}`
  const dir = stateFile(repo, "finish-rerun")
  if (mode !== "rerun")
    dir.write((folder) => {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, marker), "")
    })
  return withRoutingRound(repo, pr, () => {
    let round: RoutingRound | null = { pr, round: randomUUID(), startedAt: new Date().toISOString() }
    try {
      store(repo, round)
    } catch (error) {
      routingRetryFile(repo, pr).write(removeIfPresent)
      round = null
      process.stderr.write(`finish-pr: PR ${pr} 마무리 회차를 남기지 못했다: ${(error as Error).message}\n`)
    }
    try {
      markFinishStarted(repo, pr, mode === "direct" ? "direct" : "queue")
      if (!round && !Number.isFinite(routingStart(repo, pr))) throw new Error("마무리 시작 시각을 남기지 못했다")
    } catch (error) {
      if (!round) throw error
      process.stderr.write(`finish-pr: 마무리 표시를 남기지 못했다: ${(error as Error).message}\n`)
    }
    dir.write((folder) => {
      for (const name of requests(folder, pr)) {
        const match = /^\d+\.(?:start-(\d+)-[\da-f-]+|(\d+)\.tmp)$/.exec(name)
        if (match && !alive(Number(match[1] ?? match[2]), { keepOnUnknownError: true })) removeIfPresent(join(folder, name))
      }
    })
    if (mode !== "direct") rerunFile(repo, pr).write(removeIfPresent)
    if (mode !== "rerun") dir.write((folder) => removeIfPresent(join(folder, marker)))
    return round
  })
}
