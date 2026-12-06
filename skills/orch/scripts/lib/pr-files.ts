// gh pr list 와 gh pr view 의 files 는 GraphQL files(first: 100) 이라 이 개수면 뒤가 빠졌을 수 있다.
// 예약, 자동 머지, 머지 전 검사, 머지 큐가 여기서 다시 읽는다. 실패하면 예약하지 않거나 그 PR 을 머지하지 않는다.
// 다시 읽기: files 가 PR_FILES_CAP 개 이상이면 `gh repo view --json url` 로 호스트와 owner/repo 를 읽고
// `gh api --hostname <호스트> --paginate repos/<owner>/<repo>/pulls/<번호>/files` 로 받는다.
// 호스트를 아는 호출자는 slug.current 를 미리 채워 repo view 를 건너뛴다.
// gh api 는 origin 을 보지 않아 호스트를 빼면 github.com 으로 간다. 두 조회 모두 캐시를 쓰지 않는다.

import { apiTarget, ghJson } from './gh.ts'
import { pullRequestFiles } from './reservations.ts'

export const PR_FILES_CAP = 100

// GitHub pulls files API 는 이 개수에서 잘린다. 그 개수면 호출자가 diffNameStatusArgs 로 전체를 구한다.
// https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files
export const GITHUB_PR_FILES_MAX = 3000

export type NameStatusFile = { filename: string; previous_filename: string | null; status: string }

const NAME_STATUS: Record<string, string> = { A: 'added', M: 'modified', D: 'removed', T: 'changed' }

// `git diff --name-status -M` 출력. 한 줄이라도 읽지 못하면 null 이다. 빠뜨린 채 나머지로 통과하지 않으려는 것이다.
// 인용된 경로(core.quotepath)는 통째로 거절한다. 따옴표를 벗겨 읽으면 경로가 달라질 수 있다.
export function parseDiffNameStatus(text: string): NameStatusFile[] | null {
  const files: NameStatusFile[] = []
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab <= 0) return null
    const mark = line.slice(0, tab)
    const rest = line.slice(tab + 1)
    const renamed = /^[RC]\d*$/.exec(mark)
    if (renamed) {
      const cut = rest.indexOf('\t')
      if (cut <= 0 || rest.indexOf('\t', cut + 1) !== -1) return null
      const previous = rest.slice(0, cut)
      const filename = rest.slice(cut + 1)
      if (!filename || previous.startsWith('"') || filename.startsWith('"')) return null
      files.push({ filename, previous_filename: previous, status: mark.startsWith('R') ? 'renamed' : 'copied' })
      continue
    }
    const status = NAME_STATUS[mark]
    if (!status || rest.includes('\t') || rest.startsWith('"')) return null
    files.push({ filename: rest, previous_filename: null, status })
  }
  return files
}

// 계획 폴더 검사와 통합 테스트 파일 목록이 3000개 상한 너머를 같은 명령으로 읽는다.
export function diffNameStatusArgs(base: string, head: string): string[] {
  return ['diff', '--name-status', '-M', `origin/${base}...${head}`]
}

export type RepoSlug = { slug: string; host: string }

function repositoryTarget(repo: string): { ok: true; slug: string; host: string } | { ok: false; error: string } {
  const viewed = ghJson<{ url?: unknown }>(['repo', 'view', '--json', 'url'], { cwd: repo, cache: false })
  if (!viewed.ok) return viewed
  const target = typeof viewed.data.url === 'string' ? apiTarget(viewed.data.url) : null
  if (!target) return { ok: false, error: '저장소 주소를 읽지 못해 잘린 PR 파일 목록을 다시 읽지 못한다' }
  return { ok: true, slug: target.slug, host: target.host }
}

// files 가 PR_FILES_CAP 개 미만이면 받은 목록을 그대로 돌려준다. 그 개수 이상이면 pulls files API 로 다시 읽는다.
export function completePullFiles(
  repo: string,
  row: Record<string, unknown>,
  slug: { current: RepoSlug | null },
): { ok: true; files: unknown } | { ok: false; error: string } {
  const files = row.files
  if (!Array.isArray(files) || files.length < PR_FILES_CAP) return { ok: true, files }
  const number = row.number
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    return { ok: false, error: '열린 PR 번호가 없어 잘린 파일 목록을 다시 읽지 못한다' }
  }
  if (!slug.current) {
    const got = repositoryTarget(repo)
    if (!got.ok) return got
    slug.current = { slug: got.slug, host: got.host }
  }
  const listed = ghJson<unknown>(
    ['api', '--hostname', slug.current.host, '--paginate', `repos/${slug.current.slug}/pulls/${number}/files`],
    { cwd: repo, cache: false },
  )
  if (!listed.ok) return { ok: false, error: `PR ${number} 의 잘린 파일 목록을 다시 읽지 못했다: ${listed.error}` }
  if (!Array.isArray(listed.data) || listed.data.length === 0) {
    return { ok: false, error: `PR ${number} 의 파일 목록을 다시 읽었지만 비었다` }
  }
  return { ok: true, files: pullRequestFiles(listed.data) }
}
