import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { changes, commit, EXPORT_RECORD, ExportError, git, hashSnapshot, MAIN, preserveVersion, type Snapshot, type TeamSnapshot } from './team-skill-content.ts'
import type { ExportRecord } from './team-skill-records.ts'

export function validateTeamRoot(team: string): string {
  const root = realpathSync(team)
  const top = git(root, ['rev-parse', '--show-toplevel']).toString().trim()
  if (root !== realpathSync(top)) throw new ExportError('TEAM_SKILLS_DIR에는 팀 워크트리의 루트를 준다')
  return root
}

function cleanWorktree(team: string, base: string): void {
  if (commit(team, 'HEAD') !== base || commit(team, MAIN) !== base) {
    throw new ExportError(`팀 워크트리의 HEAD를 최신 팀 main과 맞춘다: ${base}`)
  }
  if (
    git(team, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']).length ||
    git(team, ['ls-files', '-v', '-z'])
      .toString()
      .split('\0')
      .some((line) => /^[a-zS] /.test(line))
  ) {
    throw new ExportError('변경이 없고 모든 파일을 체크아웃한 팀 워크트리에서 실행한다')
  }
}

function stat(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** 심볼릭 링크를 따라가지 않고 상위 경로부터 쓴다. 삭제할 기존 일반 파일은 새 디렉터리가 될 수 있다. */
function checkParents(team: string, relative: string, deletes: Set<string>): void {
  const parts = relative.split('/')
  for (let depth = 1; depth < parts.length; depth++) {
    const parent = parts.slice(0, depth).join('/')
    const info = stat(join(team, parent))
    if (!info || (info.isFile() && deletes.has(parent))) return
    if (!info.isDirectory()) throw new ExportError(`팀 경로의 상위 디렉터리를 확인한다: ${parent}`)
  }
}

function writeAtomically(path: string, bytes: Buffer, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = mkdtempSync(join(dirname(path), '.skill-export-'))
  const file = join(temp, 'file')
  try {
    writeFileSync(file, bytes, { mode })
    chmodSync(file, mode)
    renameSync(file, path)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export function applyExport(team: string, teamBase: string, sourceCommit: string, before: TeamSnapshot, after: Snapshot): string[] {
  const lock = git(team, ['rev-parse', '--path-format=absolute', '--git-path', 'skill-export.lock']).toString().trim()
  try {
    mkdirSync(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ExportError('이 팀 워크트리에서 내보내기가 이미 실행 중이다')
    throw error
  }
  try {
    cleanWorktree(team, teamBase)
    const changed = changes(before.files, after)
    if (!changed.length) return []
    const destination = (key: string) => {
      const slash = key.indexOf('/')
      return `${before.roots.get(key.slice(0, slash))}/${key.slice(slash + 1)}`
    }
    const deletes = new Set(changed.filter((key) => !after.has(key)).map(destination))
    for (const [name, root] of before.roots) {
      const link = `skills/${name}`
      if (root === link) continue
      checkParents(team, link, deletes)
      const path = join(team, link)
      const target = stat(path)?.isSymbolicLink() && readlinkSync(path)
      if (target !== `../${root}`) {
        throw new ExportError(`팀 워크트리의 스킬 링크를 확인한다: ${link}`)
      }
    }

    const writes: { path: string; content: Buffer; mode: number }[] = []
    const removedDirs = new Set<string>()
    const expected = new Map([...before.files].map(([key, content]) => [destination(key), content]))
    for (const key of changed) {
      const relative = destination(key)
      checkParents(team, relative, deletes)
      const path = join(team, relative)
      // 삭제할 일반 파일 밑의 새 경로는 삭제가 끝난 뒤에 생긴다.
      const ancestors = relative
        .split('/')
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join('/'))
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
    const recorded = git(team, ['ls-tree', teamBase, '--', EXPORT_RECORD]).toString()
    if (recordInfo ? !recordInfo.isFile() || !recorded.startsWith('100644 blob ') || !readFileSync(recordPath).equals(git(team, ['show', `${teamBase}:${EXPORT_RECORD}`])) : Boolean(recorded)) {
      throw new ExportError(`팀 워크트리의 갱신 기록을 확인한다: ${EXPORT_RECORD}`)
    }
    const record: ExportRecord = {
      sourceCommit,
      teamBase,
      beforeHash: hashSnapshot(before.files),
      afterHash: hashSnapshot(after),
    }
    // 변환, 경로 검사, 기록 계산이 모두 끝난 뒤에만 스킬 파일을 바꾼다. 기록은 마지막에 쓴다.
    cleanWorktree(team, teamBase)
    for (const relative of deletes) unlinkSync(join(team, relative))
    for (const relative of [...removedDirs].sort((a, b) => b.length - a.length)) rmdirSync(join(team, relative))
    for (const { path, content, mode } of writes) writeAtomically(path, content, mode)
    writeAtomically(recordPath, Buffer.from(JSON.stringify(record, null, 2) + '\n'), 0o644)
    return changed
  } finally {
    rmdirSync(lock)
  }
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
