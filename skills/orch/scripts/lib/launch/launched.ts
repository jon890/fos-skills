// launch-worker.ts 가 띄운 worker 의 기록. cleanup/steps/worktrees.ts 가 「코디네이터가 띄운 터미널」 을 확인하는 근거다.
//
// Orca 는 worker 가 끝난 터미널에 입력이 들어가면 `user_owned` 로 기록한다. 사람이 넘겨받은 것과 이 자동 기록을 필드로 구분할 수 없어,
// 코디네이터가 띄운 터미널도 사람 터미널로 보고 워크트리를 남겼다. 띄운 쪽이 기록을 남기면 sweep 이 그 기록으로 구분한다.
//
// 자리: <orch 루트>/state/launched-workers/<dispatch>.json. dispatch 마다 파일 하나라 병렬로 띄워도 서로 덮지 않는다. 형식은 launched-workers.schema.ts 가 정의한다.
// 같은 폴더의 not-main/ 은 우회 전용 기록(lib/coordinator/not-main.schema.ts)이며 worker 목록에는 넣지 않는다.
// 다시 띄우기(--retry-of)와 `--terminal` 이어 쓰기는 새 dispatch 를 만들어 새 파일이 생긴다. send-to-worker 의 후속 일도 Orca send 의 새 dispatch 로 기록한다.
//
// 내보내는 것:
//     recordLaunch   기록을 쓴다. 실패하면 던진다
//     readLaunch     기록을 읽는다. 없거나 형식이 다르면 null
//     launchUnreadable  기록 파일은 있는데 읽지 못하면 true
//     forgetLaunch   기록을 지운다. 없어도 통과한다
//     saveUndelivered   끝낼 후속 dispatch 가 받은 지시를 기록에 적는다. 같은 dispatch 의 앞 항목은 바꾼다
//     dropUndelivered   전했거나 알린 지시를 기록에서 지운다. 기록이 없어도 통과한다
//     launchesAt     그 워크트리를 가리키는 기록 전부. 폴더가 없으면 빈 목록
//     latestTaskLaunch  같은 Task 의 가장 최근 기록. 영구 이력 도입 전 ready Task 의 호환에 쓴다
//     allLaunches    저장소의 기록 전부. 최신순
//
// 최신순은 파일 수정 시각이 큰 쪽이 앞이다. Linux 는 같은 초에 쓴 파일의 수정 시각이 같을 수 있어, 같으면 dispatch id 가 큰 쪽을 앞에 둔다.
// 동점 키가 없으면 디렉터리 읽기 순서가 순서를 정해 실행마다 최신이 달라진다.

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { namesIn, realPath, textOf } from "../fs.ts"
import { git } from "../git.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseLaunch, type Launch, type Undelivered } from "./launched-workers.schema.ts"
import { livePathOr } from "../folder-paths.ts"

const DIR = "launched-workers"

// 최신순 비교. 수정 시각이 큰 쪽이 앞이고, 같으면 dispatch id 가 큰 쪽이 앞이다(디렉터리 순서에 기대지 않는다).
function newerFirst(a: { at: number; name: string }, b: { at: number; name: string }): number {
  return b.at - a.at || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)
}

const dirOf = (repo: string): StateFile => stateFile(repo, DIR)

function fileOf(repo: string, dispatch: string): StateFile | null {
  // dispatch id 가 경로 조각이 되므로 한 단계 이름일 때만 쓴다
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) return null
  return stateFile(repo, DIR, `${dispatch}.json`)
}

export function recordLaunch(repo: string, launch: Launch): void {
  const file = fileOf(repo, launch.dispatch)
  if (!file) throw new Error(`dispatch id 를 파일 이름으로 쓸 수 없다: ${launch.dispatch}`)
  const forked = launch.base && !launch.base_commit && existsSync(join(launch.worktree, ".git")) ? git(launch.worktree, ["merge-base", `origin/${launch.base}`, "HEAD"]) : null
  if (forked?.code === 0 && forked.stdout.trim()) launch = { ...launch, base_commit: forked.stdout.trim() }
  file.write((path) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileAtomic(path, `${JSON.stringify({ ...launch, worktree: realPath(launch.worktree) })}\n`)
  })
}

export function readLaunch(repo: string, dispatch: string): Launch | null {
  const file = fileOf(repo, dispatch)
  const saved = file && textOf(file)
  if (saved === null) return null
  try {
    const launch = parseLaunch(JSON.parse(saved), dispatch)
    if (!launch) return null
    const undelivered = launch.undelivered?.map((entry) => ({ ...entry, spec: livePathOr(entry.spec) }))
    return { ...launch, spec: livePathOr(launch.spec), ...(undelivered ? { undelivered } : {}) }
  } catch {
    return null
  }
}

// 기록 파일은 있는데 읽지 못하거나 형식이 다른가. 기록이 없는 worker 와 구분한다
export function launchUnreadable(repo: string, dispatch: string): boolean {
  const file = fileOf(repo, dispatch)
  return file !== null && file.read(existsSync) && readLaunch(repo, dispatch) === null
}

export function forgetLaunch(repo: string, dispatch: string): void {
  const file = fileOf(repo, dispatch)
  file?.read((path) => rmSync(path, { force: true }))
}

export function saveUndelivered(repo: string, launch: Launch, entry: Undelivered): Launch {
  const saved = { ...launch, undelivered: [...(launch.undelivered ?? []).filter((other) => other.dispatch !== entry.dispatch), entry] }
  recordLaunch(repo, saved)
  return saved
}

export function dropUndelivered(repo: string, dispatch: string, ended: string): void {
  const launch = readLaunch(repo, dispatch)
  if (launch?.undelivered?.some((entry) => entry.dispatch === ended)) recordLaunch(repo, { ...launch, undelivered: launch.undelivered.filter((entry) => entry.dispatch !== ended) })
}

export function launchesAt(repo: string, worktree: string): Launch[] {
  const target = realPath(worktree)
  return dirOf(repo).read(() => {
    const found: Launch[] = []
    for (const name of namesIn(dirOf(repo))) {
      if (!name.endsWith(".json")) continue
      const launch = readLaunch(repo, name.slice(0, -".json".length))
      if (launch && (launch.worktree === target || launch.worktree === worktree)) found.push(launch)
    }
    return found
  })
}

// 이력 도입 전 ready Task 도 이어 띄울 수 있게 정리용 기록에서 가장 최근 dispatch 를 찾는다.
export function latestTaskLaunch(repo: string, task: string): Launch | null {
  return allLaunches(repo).find((launch) => launch.task === task) ?? null
}

// 저장소의 띄우기 기록만 최신순으로 읽는다. 우회 전용 하위 폴더는 worker 가 아니다.
export function allLaunches(repo: string): Launch[] {
  return dirOf(repo).read((dir) => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return []
      throw e
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, launch: readLaunch(repo, name.slice(0, -5)), at: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .sort(newerFirst)
      .flatMap((row) => (row.launch ? [row.launch] : []))
  })
}
