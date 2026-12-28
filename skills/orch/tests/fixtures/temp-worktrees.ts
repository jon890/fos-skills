// 정리 테스트의 임시 워크트리. 세계(fx)는 fixtures/cleanup-sweep.ts 가 소유한다.
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { GRACE_MS, loadEntries, saveEntries } from "../../scripts/lib/cleanup/orphan-record.ts"
import { writeMarker, writeTempRecord } from "../../scripts/lib/cleanup/temp-records.ts"
import type { TempRecord } from "../../scripts/lib/cleanup/temp-worktrees.schema.ts"
import { stateFile } from "../../scripts/lib/state-layout.ts"
import { reloadCleanupGitHub } from "./cleanup-github.ts"
import { fx, git, inWorld, save } from "./cleanup-sweep.ts"

// push 한 적 없는 커밋이 든 PR 을 물으면 GitHub 가 422 를 낸다
export function answerNotPushed(): void {
  fx.ghFailOn = ["/pulls?per_page"]
  fx.ghFailText = "gh: No commit found for SHA (HTTP 422)\n"
}

// 명령 없이 만든 임시 워크트리
export function plainTemp(path = join(fx.wts, "temp-a"), ref = "origin/main"): string {
  git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, ref)
  return path
}

// 이미 있는 워크트리에 temp-add 가 남기는 표식과 기록을 둔다. 이름은 a 하나다
export function recordTemp(path: string, until: TempRecord["until"] = { pr: 7 }, over: Partial<TempRecord> = {}): string {
  const sha = git("-C", path, "rev-parse", "HEAD")
  inWorld(() => {
    writeMarker(path, "m-a")
    writeTempRecord(fx.repo, { name: "a", path, sha, on_remote: true, at: new Date().toISOString(), session: null, run: "run_maker", reason: "합쳐 보기", until, marker: "m-a", ...over })
  })
  return path
}

export function breakTempRecord(): void {
  inWorld(() => stateFile(fx.repo, "temp-worktrees", "a.json").write((at) => writeFileSync(at, "{")))
}

export function dropTempRecordFile(): void {
  inWorld(() => stateFile(fx.repo, "temp-worktrees", "a.json").write((at) => rmSync(at)))
}

// 그 워크트리의 HEAD reflog 가 git gc 로 비워진 상태
export function emptyReflog(path: string): void {
  const run = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => (args.includes("reflog") && (args.includes(path) || call?.cwd === path) ? { code: 0, stdout: "", stderr: "", timedOut: false } : run(args, call))
}

// 워크트리에서 커밋 하나를 만든다. push 하지 않는다
export function commitIn(path: string, file = "mine.txt"): string {
  writeFileSync(join(path, file), file)
  git("-C", path, "add", "-A")
  git("-C", path, "commit", "-q", "-m", file)
  return git("-C", path, "rev-parse", "HEAD")
}

// `git init` 이 만드는 모양의 저장소를 폴더에 둔다. 가짜 git 에는 알리지 않는다
export function plantRepo(dir: string, bare = false): void {
  const at = bare ? dir : join(dir, ".git")
  for (const sub of ["objects/info", "objects/pack", "refs/heads", "refs/tags"]) mkdirSync(join(at, sub), { recursive: true })
  writeFileSync(join(at, "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(at, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = ${bare}\n`)
}

// 이 저장소의 cleanup.orphan 설정
export function orphanConfig(orphan: unknown): void {
  mkdirSync(join(fx.repo, ".orch"), { recursive: true })
  writeFileSync(join(fx.repo, ".orch", "config.json"), JSON.stringify({ cleanup: { orphan } }))
}

// 브랜치의 대상을 처음 본 때와 새 버전이 처음 본 때를 하루 앞으로 당긴다
export function ageOrphans(): void {
  const past = new Date(Date.now() - GRACE_MS - 1000).toISOString()
  inWorld(() => {
    const all = loadEntries(fx.repo)
    for (const entry of Object.values(all)) {
      if (entry.temp) continue
      entry.first_seen = past
      if (entry.save_since) entry.save_since = past
      if (entry.auto_since) entry.auto_since = past
    }
    saveEntries(fx.repo, all)
  })
}

// 임시 워크트리를 처음 본 때와 마지막으로 쓴 때, 새 버전이 처음 본 때를 하루 앞으로 당긴다. checked 면 마지막으로 확인한 때도 당긴다
export function ageTemps(checked = false): void {
  const past = new Date(Date.now() - GRACE_MS - 1000).toISOString()
  inWorld(() => {
    const all = loadEntries(fx.repo)
    for (const entry of Object.values(all)) {
      if (!entry.temp) continue
      Object.assign(entry.temp, { unowned_since: past, ...(entry.temp.used_at && { used_at: past }) })
      if (entry.auto_since) entry.auto_since = past
      if (checked && entry.checked_at) entry.checked_at = past
    }
    saveEntries(fx.repo, all)
  })
}

// 도는 중인 가짜가 바뀐 세계를 보게 한다
export function saveNow(): void {
  save()
  reloadCleanupGitHub(fx.env.FAKE_STATE!)
}

// 이 명령이 저장소를 찾는 호출이다. 다른 곳은 이것을 워크트리에서 부르지 않는다
const REMOVER_START = "rev-parse --path-format=absolute --git-common-dir"

// 삭제 명령이 path 를 받아 첫 git 을 부르기 바로 앞에 act 를 끼워 넣는다. command 를 주면 워크트리에서 그 git 을 처음 부를 때다.
// 끼워 넣었는지 돌려주는 함수를 낸다
export function onRemover(path: string, act: () => void, command = REMOVER_START): () => boolean {
  const run = fx.git.run
  let done = false
  fx.git.run = (args, call) => {
    if (!done && args.join(" ") === `-C ${path} ${command}`) {
      done = true
      act()
      saveNow()
    }
    return run.call(fx.git, args, call)
  }
  return () => done
}

// 띄우기 기록의 내용을 깨뜨리고 그 경로를 준다
export function breakLaunch(dispatch: string): string {
  return inWorld(() => {
    const file = stateFile(fx.repo, "launched-workers", `${dispatch}.json`)
    file.write((at) => (mkdirSync(dirname(at), { recursive: true }), writeFileSync(at, "{")))
    return `${file}`
  })
}

// 세 번째 확인이 전용 ref 를 읽은 바로 뒤에 act 를 끼워 넣는다. 확인은 그 뒤의 변화를 보지 못한다
export function afterLastConfirm(act: () => void): () => boolean {
  let armed = false
  let done = false
  beforeConfirm(3, () => (armed = true))
  const run = fx.git.run
  fx.git.run = (args, call) => {
    const answer = run.call(fx.git, args, call)
    if (armed && !done && args.includes("refs/worktree/")) {
      done = true
      act()
      saveNow()
    }
    return answer
  }
  return () => done
}

// 삭제 직전 확인 가운데 nth 번째가 대상을 다시 모으기 바로 앞에 act 를 끼워 넣는다. 부른 확인의 수를 돌려주는 함수를 낸다.
// 모으기는 워크트리 목록을 읽고 바로 브랜치 목록을 읽는다. 첫 모으기는 판정이다
export function beforeConfirm(nth: number, act: () => void): () => number {
  const run = fx.git.run
  let collected = 0
  let armed = false
  let done = false
  fx.git.run = (args, call) => {
    const line = args.join(" ")
    if (line.includes("worktree list --porcelain") && armed) {
      armed = false
      if (collected === nth && !done) {
        done = true
        act()
        saveNow()
      }
    }
    if (line.includes("for-each-ref --format=%(refname:lstrip=2) refs/heads")) {
      collected += 1
      armed = true
    }
    return run.call(fx.git, args, call)
  }
  return () => collected - 1
}
