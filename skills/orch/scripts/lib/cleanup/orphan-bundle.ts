// 주인 없는 것을 지우기 전에, 기준 브랜치에 없는 커밋을 휴지통 폴더에 git bundle 로 보관한다. 커밋만 담고 파일은 담지 않는다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "커밋 보관" 이 갖는다. 무엇을 보관할지는 cleanup/steps/orphan-collect.ts 가 고르고, 지우기 전에 orphan-delete.ts 가 부른다.
// 기준에 있는 커밋은 빼고 담는다. 그래서 되살릴 때는 기준 브랜치의 이력이 있는 같은 저장소에서 받는다.

import { lstatSync, mkdirSync, rmSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../config.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import type { RunResult } from "../proc.ts"
import { shQuote } from "../py.ts"

// 브랜치가 아닌 커밋(전용 ref, 브랜치 밖의 커밋)을 담고 되살릴 때 쓰는 이름. bundle 은 이름이 있는 것만 담는다
const KEPT_REF = "refs/orch/kept/"
const BUNDLE_MS = 120_000

// 보관할 커밋 하나. local 은 원격에서 찾지 못해 이 컴퓨터에만 있다는 뜻이다. 아니면 원격에 있다
export type Save = { sha: string; ref: string; local: boolean }

export const keptRef = (sha: string): string => `${KEPT_REF}${sha}`

// 이 컴퓨터에만 있는 커밋도 보관하고 지울지. 설정을 읽지 못하면 지우지 않는 쪽이다
export function bundlesLocal(repo: string): boolean {
  try {
    return readKeys(loadConfig(repo), "cleanup", ["orphan"]).orphan?.bundle_local === true
  } catch {
    return false
  }
}

const run = (repo: string, ...args: string[]): RunResult => git(repo, args, { timeoutMs: BUNDLE_MS })
const failure = (done: RunResult): string => (done.timedOut ? "시간 초과" : oneLine(done.stderr) || `종료 코드 ${done.code}`)

// git 이 읽을 수 있고 바로 그 커밋들을 담았는지. 아니면 그 이유다.
// 만드는 사이 브랜치가 움직이면 다른 커밋이 담기고, 기준에 있는 것은 빠지므로 이름과 해시까지 견준다
function problem(repo: string, file: string, saves: readonly Save[]): string | null {
  const verified = run(repo, "bundle", "verify", file)
  if (verified.code !== 0) return failure(verified)
  const listed = run(repo, "bundle", "list-heads", file)
  if (listed.code !== 0) return failure(listed)
  const has = listed.stdout.split("\n").filter(Boolean).sort().join("\n")
  const want = saves.map(({ sha, ref }) => `${sha} ${ref}`)
  return has === want.sort().join("\n") ? null : "담긴 커밋이 다르다"
}

function taken(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

// 보관하고 확인한 파일의 경로. 하지 못했으면 그 이유다. without 은 이미 있는 것으로 보고 뺄 기준 브랜치의 ref 다.
// 삭제가 뒤에서 막히면 다음 차례가 같은 커밋을 또 보관하려 하므로, 같은 것이 담긴 같은 날의 파일은 다시 쓴다
export function bundle(repo: string, trash: string, name: string, saves: readonly Save[], without: string): { file: string } | { why: string } {
  const made: string[] = []
  // 얕은 클론은 이력이 끊긴 자리를 저장소에만 적어 둔다. git gc 가 그 기록을 비우면 bundle verify 를 통과한 파일로도 되살리지 못한다
  if (run(repo, "rev-parse", "--is-shallow-repository").stdout.trim() !== "false") return { why: "얕은 클론이라 되살릴 수 있게 보관하지 못한다. 다음: `git fetch --unshallow` 로 이력을 받는다" }
  try {
    const dir = join(resolve(trash), "orphan-bundles", basename(repo))
    mkdirSync(dir, { recursive: true })
    const stem = join(dir, [...name.replace(/[^\p{L}\p{N}._-]+/gu, "-")].slice(0, 60).join(""))
    let file = `${stem}.bundle`
    for (let n = 2; taken(file); n += 1) {
      if (problem(repo, file, saves) === null) return { file }
      file = `${stem}.${n}.bundle`
    }
    for (const { sha, ref } of saves) {
      // 전에 되살려 둔 것이면 이미 있다. 그것은 지우지 않는다
      if (!ref.startsWith(KEPT_REF) || run(repo, "rev-parse", "--verify", "-q", ref).code === 0) continue
      const done = run(repo, "update-ref", ref, sha)
      if (done.code !== 0) return { why: failure(done) }
      made.push(ref)
    }
    const created = run(repo, "bundle", "create", file, ...saves.map(({ ref }) => ref), `^${without}`)
    const why = created.code === 0 ? problem(repo, file, saves) : failure(created)
    if (why === null) return { file }
    rmSync(file, { force: true })
    return { why }
  } catch (e) {
    return { why: oneLine((e as Error).message) }
  } finally {
    for (const ref of made) run(repo, "update-ref", "-d", ref)
  }
}

// 보관한 커밋을 같은 이름으로 되살리는 명령. fetch.prune 이 켜져 있어도 다른 ref 를 지우지 않게 이름을 하나씩 적는다
export function restoreCommand(repo: string, file: string, refs: readonly string[]): string {
  return `git -C ${shQuote(repo)} fetch ${shQuote(file)} ${refs.map((ref) => shQuote(`${ref}:${ref}`)).join(" ")}`
}
