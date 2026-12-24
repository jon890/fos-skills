import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { changes, commit, EXPORT_RECORD, ExportError, git, gitResult, hashSnapshot, MAIN, preserveVersion, type Snapshot, type TeamSnapshot } from "./team-skill-content.ts"
import type { ExportRecord } from "./team-skill-records.ts"

export function validateTeamRoot(team: string): string {
  const root = realpathSync(team)
  const top = git(root, ["rev-parse", "--show-toplevel"]).toString().trim()
  if (root !== realpathSync(top)) throw new ExportError("TEAM_SKILLS_DIR에는 팀 워크트리의 루트를 준다")
  return root
}

function cleanWorktree(team: string): void {
  if (
    git(team, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]).length ||
    git(team, ["ls-files", "-v", "-z"])
      .toString()
      .split("\0")
      .some((line) => /^[a-zS] /.test(line))
  ) {
    throw new ExportError("변경이 없고 모든 파일을 체크아웃한 팀 워크트리에서 실행한다")
  }
}

function checkCheckout(team: string, teamBase: string, head: string, branch?: string): void {
  if (commit(team, "HEAD") !== head || commit(team, MAIN) !== teamBase) {
    throw new ExportError(`팀 워크트리의 HEAD를 최신 팀 main과 맞춘다: ${teamBase}`)
  }
  if (branch) {
    const checkedOut = git(team, ["branch", "--show-current"]).toString().trim()
    if (branch === "main" || checkedOut !== branch) {
      throw new ExportError(`지정한 팀 PR 브랜치를 체크아웃한 워크트리에서 실행한다: ${branch}`)
    }
  }
  cleanWorktree(team)
}

function stat(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** 심볼릭 링크를 따라가지 않고 상위 경로부터 쓴다. 삭제할 기존 일반 파일은 새 디렉터리가 될 수 있다. */
function checkParents(team: string, relative: string, deletes: Set<string>): void {
  const parts = relative.split("/")
  for (let depth = 1; depth < parts.length; depth++) {
    const parent = parts.slice(0, depth).join("/")
    const info = stat(join(team, parent))
    if (!info || (info.isFile() && deletes.has(parent))) return
    if (!info.isDirectory()) throw new ExportError(`팀 경로의 상위 디렉터리를 확인한다: ${parent}`)
  }
}

function writeAtomically(path: string, bytes: Buffer, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = mkdtempSync(join(dirname(path), ".skill-export-"))
  const file = join(temp, "file")
  try {
    writeFileSync(file, bytes, { mode })
    chmodSync(file, mode)
    renameSync(file, path)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

type BranchUpdate = { branch: string; readTeam: (ref: string) => TeamSnapshot }

export function applyExport(team: string, teamBase: string, sourceCommit: string, before: TeamSnapshot, after: Snapshot, update?: BranchUpdate) {
  const lock = git(team, ["rev-parse", "--path-format=absolute", "--git-path", "skill-export.lock"]).toString().trim()
  try {
    mkdirSync(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ExportError("이 팀 워크트리에서 내보내기가 이미 실행 중이다")
    throw error
  }
  try {
    let head = update ? commit(team, "HEAD") : teamBase
    checkCheckout(team, teamBase, head, update?.branch)
    if (update) {
      const result = gitResult(team, ["-c", "rerere.enabled=false", "merge", "--ff", "--commit", "--no-edit", "--no-autostash", "--no-overwrite-ignore", teamBase])
      if (result.status !== 0) {
        const detail = Buffer.concat([result.stdout ?? Buffer.alloc(0), result.stderr ?? Buffer.alloc(0)])
          .toString()
          .trim()
        throw new ExportError(`최신 팀 main 병합에 실패해 내보내기를 멈췄다: ${update.branch}\n${detail || result.error?.message || ""}`.trimEnd())
      }
      head = commit(team, "HEAD")
    }
    const previous = update ? update.readTeam(head) : before
    const changed = changes(previous.files, after)
    if (!update && !changed.length) return { changed, recordChanged: false, previous }
    const destination = (key: string) => {
      const slash = key.indexOf("/")
      return `${previous.roots.get(key.slice(0, slash))}/${key.slice(slash + 1)}`
    }
    const deletes = new Set(changed.filter((key) => !after.has(key)).map(destination))
    // 없앤 스킬의 본체만 지우고 링크를 남기면 다음 내보내기가 그 커밋을 읽지 못한다.
    const deadLinks: string[] = []
    for (const [name, root] of previous.roots) {
      const link = `skills/${name}`
      if (root === link) continue
      checkParents(team, link, deletes)
      const path = join(team, link)
      const target = stat(path)?.isSymbolicLink() && readlinkSync(path)
      if (target !== `../${root}`) {
        throw new ExportError(`팀 워크트리의 스킬 링크를 확인한다: ${link}`)
      }
      if (![...after.keys()].some((key) => key.startsWith(`${name}/`))) deadLinks.push(link)
    }

    const writes: { path: string; content: Buffer; mode: number }[] = []
    const removedDirs = new Set<string>()
    const expected = new Map([...previous.files].map(([key, content]) => [destination(key), content]))
    for (const key of changed) {
      const relative = destination(key)
      checkParents(team, relative, deletes)
      const path = join(team, relative)
      // 삭제할 일반 파일 밑의 새 경로는 삭제가 끝난 뒤에 생긴다.
      const ancestors = relative
        .split("/")
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join("/"))
      const info = ancestors.some((parent) => deletes.has(parent)) ? undefined : stat(path)
      const previous = expected.get(relative)
      if (previous) {
        if (!info?.isFile() || !readFileSync(path).equals(previous.raw)) {
          throw new ExportError(`팀 워크트리의 파일이 기준 커밋과 다르다: ${relative}`)
        }
      } else if (info?.isDirectory()) {
        checkRemovedDirectory(team, relative, deletes, removedDirs)
      } else if (info) {
        throw new ExportError(`팀 워크트리에 덮어쓸 파일이 이미 있다: ${relative}`)
      }
      const entry = after.get(key)
      if (entry) writes.push({ path, content: preserveVersion(entry.common, previous?.version), mode: entry.executable ? 0o755 : 0o644 })
    }

    const recordPath = join(team, EXPORT_RECORD)
    checkParents(team, EXPORT_RECORD, deletes)
    const recordInfo = stat(recordPath)
    const currentRecord = readRecord(team, head)
    if (recordInfo ? !recordInfo.isFile() || !currentRecord || !readFileSync(recordPath).equals(currentRecord) : Boolean(currentRecord)) {
      throw new ExportError(`팀 워크트리의 갱신 기록을 확인한다: ${EXPORT_RECORD}`)
    }
    const record: ExportRecord = {
      sourceCommit,
      teamBase,
      beforeHash: hashSnapshot(before.files),
      afterHash: hashSnapshot(after),
    }
    // 원본이 팀 main과 같으면 PR에만 남은 옛 갱신 기록도 팀 main의 상태로 돌린다.
    const nextRecord = record.beforeHash === record.afterHash ? readRecord(team, teamBase) : Buffer.from(JSON.stringify(record, null, 2) + "\n")
    const recordChanged = currentRecord ? !nextRecord?.equals(currentRecord) : Boolean(nextRecord)
    // 변환, 경로 검사, 기록 계산이 모두 끝난 뒤에만 스킬 파일을 바꾼다. 기록은 마지막에 쓴다.
    checkCheckout(team, teamBase, head, update?.branch)
    for (const relative of [...deletes, ...deadLinks]) unlinkSync(join(team, relative))
    for (const relative of [...removedDirs].sort((a, b) => b.length - a.length)) rmdirSync(join(team, relative))
    for (const { path, content, mode } of writes) writeAtomically(path, content, mode)
    if (recordChanged) {
      if (nextRecord) writeAtomically(recordPath, nextRecord, 0o644)
      else unlinkSync(recordPath)
    }
    return { changed, recordChanged, previous }
  } finally {
    rmdirSync(lock)
  }
}

function readRecord(team: string, ref: string): Buffer | undefined {
  const entry = git(team, ["ls-tree", ref, "--", EXPORT_RECORD]).toString()
  if (!entry) return
  if (!entry.startsWith("100644 blob ")) throw new ExportError(`팀 워크트리의 갱신 기록을 확인한다: ${EXPORT_RECORD}`)
  return git(team, ["show", `${ref}:${EXPORT_RECORD}`])
}

function checkRemovedDirectory(team: string, relative: string, deletes: Set<string>, removedDirs: Set<string>): void {
  // 이 디렉터리 자리에 파일을 쓸 때 무시된 파일이나 팀 발행 파일은 지우지 않는다.
  for (const child of readdirSync(join(team, relative), { withFileTypes: true })) {
    const member = posix.join(relative, child.name)
    if (child.isDirectory()) checkRemovedDirectory(team, member, deletes, removedDirs)
    else if (!deletes.has(member)) throw new ExportError(`팀 워크트리에 보존해야 할 파일이 있다: ${member}`)
  }
  removedDirs.add(relative)
}
