import { spawnSync } from 'node:child_process'
import {
  ancestor, changes, equal, EXPORT_RECORD, ExportError, git, gitResult, hashSnapshot, IMPORT_RECORD,
  type Snapshot,
} from './team-skill-content.ts'

export type ExportRecord = {
  sourceCommit: string
  teamBase: string
  beforeHash: string
  afterHash: string
}

type ImportRecord = { teamCommit: string; sourceMerge: string; teamOnlyPaths: string[] }
type ReviewPoint = { teamCommit: string; imported?: ImportRecord; exported?: ExportRecord }
type TeamReader = (ref: string) => { files: Snapshot }

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const HASH = /^[a-f0-9]{64}$/

function objectAt(repo: string, ref: string, file: string): Record<string, unknown> | undefined {
  const entry = git(repo, ['ls-tree', ref, '--', file]).toString()
  if (!entry) return undefined
  if (!entry.startsWith('100644 blob ')) throw new ExportError(`기록 경로가 일반 파일이 아니다: ${file}`)
  try {
    const value = JSON.parse(git(repo, ['show', `${ref}:${file}`]).toString())
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // 경로와 기준을 포함한 메시지로 알린다.
  }
  throw new ExportError(`기록을 읽지 못했다: ${file} (${ref})`)
}

function recordMerge(repo: string, main: string, file: string): string {
  return git(repo, ['log', '--first-parent', '-1', '--format=%H', main, '--', file]).toString().trim()
}

function importRecord(source: string, sourceMain: string, skills: string[]): ImportRecord | undefined {
  const value = objectAt(source, sourceMain, IMPORT_RECORD)
  if (!value) return undefined
  const { teamCommit, reviewed } = value
  if (typeof teamCommit !== 'string' || !COMMIT.test(teamCommit) || !Array.isArray(reviewed) ||
    !reviewed.every((entry) => entry && skills.includes(entry.skill) &&
      ['imported', 'equivalent', 'team-only'].includes(entry.disposition) && typeof entry.reason === 'string' && entry.reason.trim() &&
      (entry.disposition !== 'team-only' || (Array.isArray(entry.paths) && entry.paths.length > 0 &&
        entry.paths.every((path: unknown) => typeof path === 'string' &&
          path.split('/').every((part) => part && part !== '.' && part !== '..')))))) {
    throw new ExportError(`팀 변경 반영 기록의 형식을 확인한다: ${IMPORT_RECORD}`)
  }
  const teamOnlyPaths = reviewed.filter((entry) => entry.disposition === 'team-only')
    .flatMap((entry) => (entry.paths as string[]).map((path) => `${entry.skill}/${path}`))
  return { teamCommit, sourceMerge: recordMerge(source, sourceMain, IMPORT_RECORD), teamOnlyPaths }
}

function exportRecord(team: string, teamMain: string, readTeam: TeamReader): (ExportRecord & { merge: string }) | undefined {
  const merge = recordMerge(team, teamMain, EXPORT_RECORD)
  if (!merge) return undefined
  const value = objectAt(team, teamMain, EXPORT_RECORD)
  if (!value) throw new ExportError(`팀 갱신 기록이 삭제됐다: ${EXPORT_RECORD}`)
  const { sourceCommit, teamBase, beforeHash, afterHash } = value
  if (typeof sourceCommit !== 'string' || !COMMIT.test(sourceCommit) || typeof teamBase !== 'string' || !COMMIT.test(teamBase) ||
    typeof beforeHash !== 'string' || !HASH.test(beforeHash) || typeof afterHash !== 'string' || !HASH.test(afterHash)) {
    throw new ExportError(`팀 갱신 기록의 형식을 확인한다: ${EXPORT_RECORD}`)
  }
  const parent = git(team, ['rev-parse', `${merge}^1`]).toString().trim()
  if (!ancestor(team, teamBase, parent) || hashSnapshot(readTeam(teamBase).files) !== beforeHash ||
    hashSnapshot(readTeam(parent).files) !== beforeHash || hashSnapshot(readTeam(merge).files) !== afterHash) {
    throw new ExportError(`팀 main에 적용된 내용과 갱신 기록이 다르다: ${EXPORT_RECORD} (${merge})`)
  }
  return { sourceCommit, teamBase, beforeHash, afterHash, merge }
}

export function reviewPoint(source: string, sourceMain: string, team: string, teamMain: string, skills: string[], readTeam: TeamReader): ReviewPoint {
  const imported = importRecord(source, sourceMain, skills)
  if (imported && !ancestor(team, imported.teamCommit, teamMain)) {
    throw new ExportError(`반영 기록의 커밋이 팀 main에 없다: ${imported.teamCommit}`)
  }
  const exported = exportRecord(team, teamMain, readTeam)
  if (exported && (!imported || ancestor(team, imported.teamCommit, exported.merge))) {
    return { teamCommit: exported.merge, imported, exported }
  }
  if (imported && (!exported || ancestor(team, exported.merge, imported.teamCommit))) {
    return { teamCommit: imported.teamCommit, imported, exported }
  }
  throw new ExportError(`팀 변경을 대조한 기준을 확인할 수 없다. 첫 대조를 마친 뒤 원본 main에 ${IMPORT_RECORD}을 남긴다.`)
}

export function checkSource(source: string, sourceSha: string, point: ReviewPoint): void {
  for (const required of [point.imported?.sourceMerge, point.exported?.sourceCommit]) {
    if (required && !ancestor(source, required, sourceSha)) {
      throw new ExportError(`적용할 원본 커밋에 반영 기록이나 마지막 갱신의 원본이 없다: ${required}`)
    }
  }
}

function teamRepoSlug(repo: string): { host: string; slug: string } | undefined {
  const remote = gitResult(repo, ['config', '--get', 'remote.origin.url']).stdout?.toString().trim() ?? ''
  const match = /^(?:(?:https?|ssh):\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/|[^/@]+@([^/:]+):)([\w.-]+\/[\w.-]+)$/.exec(remote)
  if (match) return { host: match[1] ?? match[2], slug: match[3].replace(/\.git$/, '') }
}

function pullRequests(repo: string, sha: string): string[] {
  const origin = teamRepoSlug(repo)
  if (!origin) return []
  const result = spawnSync('gh', ['api', '--hostname', origin.host, '--paginate', `repos/${origin.slug}/commits/${sha}/pulls`,
    '--jq', '.[] | select(.base.ref == "main" and .merged_at != null) | .html_url'],
  { cwd: repo, encoding: 'utf8', timeout: 10000 })
  return result.status === 0 ? [...new Set(result.stdout.trim().split('\n').filter(Boolean))] : []
}

export function reportTeamChanges(
  team: string, baseline: string, main: string, readTeam: TeamReader, lookupPRs: boolean,
  include = (_path: string) => true, heading = '아직 반영하지 않은 팀 변경',
): boolean {
  const before = readTeam(baseline).files
  const after = readTeam(main).files
  const pending = changes(before, after).filter(include)
  if (!pending.length) return false

  const commits = git(team, ['log', '--first-parent', '--reverse', '--format=%H', `--ancestry-path=${baseline}`, `${baseline}..${main}`])
    .toString().trim().split('\n').filter(Boolean)
  const history = commits.map((sha) => ({ sha, files: readTeam(sha).files }))
  const byCommit = new Map<string, string[]>()
  for (const path of pending) {
    const states = [{ sha: baseline, content: before.get(path) }]
    for (const { sha, files } of history) {
      const content = files.get(path)
      const existing = states.findIndex((state) => equal(state.content, content))
      if (existing >= 0) states.splice(existing + 1)
      else states.push({ sha, content })
    }
    for (const { sha } of states.slice(1)) {
      const paths = byCommit.get(sha) ?? []
      paths.push(path)
      byCommit.set(sha, paths)
    }
    if (states.length === 1) {
      const paths = byCommit.get(main) ?? []
      paths.push(path)
      byCommit.set(main, paths)
    }
  }
  console.log(`${heading} (${baseline} → ${main})`)
  for (const [sha, paths] of byCommit) {
    const prs = lookupPRs ? pullRequests(team, sha) : []
    console.log(`  ${sha}${lookupPRs ? (prs.length ? ` ${prs.join(' ')}` : ' (팀 PR 링크를 찾지 못했다)') : ''}`)
    for (const path of paths.sort()) {
      const kind = !before.has(path) ? '추가' : !after.has(path) ? '삭제' : '수정'
      console.log(`    ${kind} skills/${path}`)
    }
  }
  return true
}
