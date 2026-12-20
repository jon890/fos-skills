// Orca worker-start 는 Claude 실행 인자(--add-dir)를 받지 않는다. 지시서와 명시적으로 가리킨
// 로컬 파일을 worker 워크트리의 git 무시 폴더에 복사해 외부 읽기 확인 창을 피한다.
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { ensure, orchDir } from '../paths.ts'
import { ownMark } from '../spec/common-document.ts'
import { readSpecFrontmatter, updateSpecFrontmatter } from '../spec/spec-frontmatter.ts'

const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.ts', '.tsx', '.js', '.py', '.sh'])
// `/` 가 든 상대 경로로 적은 공통 지시서. 절대경로 안의 조각은 앞 글자가 `/` 라 잡지 않는다
const COMMON_RELATIVE = /(^|[\s`'"(<[:])((?:\.{1,2}\/)?(?:[\w.-]+\/)+spec-common\.md)(?![\w.-])/gm
// 주 checkout 의 orch 폴더에만 있는 자료(`.orch/data/`), worker 반환 파일(`.orch/from-workers/`), 지시서 첨부(`.orch/specs/<지시서 이름>/`)를
// 상대 경로로 적은 낱말. 첨부는 주 checkout 절대경로로 바꾼 뒤 아래 절대경로 처리가 복사한다.
// `.orch/scratch/` 처럼 워크트리 안에 두라는 자리는 건드리지 않는다
const ORCH_RELATIVE = /(^|[\s`'"(<[:=])(?:\.\/)?\.orch\/(?=(?:data|from-workers|specs(?=\/(?!spec-common\.md)))\/)/gm

function inside(file: string, directory: string): boolean {
  const rel = relative(directory, file)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function fileAt(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// 처음 쓰는 저장소의 파일을 정리 표시만 넣어 만든다. 뒤에 스킬이 새 값을 추가해도 정리한 저장소로 보여 막히지 않는다. 이미 있으면 그대로 둔다
export function writeOwnFile(repo: string, file: string): boolean {
  ensure('specs', repo)
  mkdirSync(dirname(file), { recursive: true })
  try {
    writeFileSync(file, `${ownMark()}\n`, { flag: 'wx' })
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  }
}

export function copyWorkerSpec(spec: string, repo: string, worktree: string): string {
  const source = realpathSync(spec)
  const sourceDir = dirname(source)
  const root = realpathSync(repo)
  const targetDir = join(worktree, '.orch', 'worker-specs', createHash('sha256').update(source).digest('hex').slice(0, 12))
  mkdirSync(targetDir, { recursive: true })
  const copied = new Map<string, string>()
  // ORCH_DIR 로 옮긴 orch 폴더의 반환 파일도 worker 가 주 checkout 의 원본을 고치게 복사하지 않는다
  const handoffDirs = [join(root, '.orch', 'from-workers'), join(orchDir(root), 'from-workers')]
  const copy = (file: string): string => {
    const real = realpathSync(file)
    const existing = copied.get(real)
    if (existing) return existing
    const name = real === join(sourceDir, 'spec-common.md') ? 'spec-common.md' : createHash('sha256').update(real).digest('hex').slice(0, 12) + '-' + basename(real)
    const destination = join(targetDir, name)
    copied.set(real, destination)
    if (!TEXT_EXTENSIONS.has(extname(real).toLowerCase())) {
      copyFileSync(real, destination)
      return destination
    }
    let contents = readFileSync(real, 'utf8')
    const document = real === source ? readSpecFrontmatter(contents) : null
    // `.orch/` 는 git 이 무시해 워크트리에 없다. 주 checkout 의 절대 경로로 바꾸면 아래 절대 경로 처리가
    // 있는 파일은 복사하고, 인계 출력 경로와 폴더는 주 checkout 을 가리킨 채로 둔다
    contents = contents.replace(ORCH_RELATIVE, (_token: string, lead: string) => `${lead}${orchDir(root)}/`)
    // from-workers 출력 경로는 그대로 둔다. 각 경로 낱말을 한 번씩 바꿔 접두사가 같은 경로를 건드리지 않는다.
    contents = contents.replace(/\/[^\s`'"<>()[\]]+/g, (token) => {
      const candidate = token.replace(/[.,;:]$/, '').replace(/(?:#.*|:\d+(?::\d+)?)$/, '')
      if (!candidate || candidate === real || !fileAt(candidate)) return token
      const resolved = realpathSync(candidate)
      if ((!inside(resolved, root) && !inside(resolved, sourceDir)) || handoffDirs.some((dir) => inside(resolved, dir))) return token
      const inWorktree = inside(resolved, root) ? join(worktree, relative(root, resolved)) : ''
      const replacement = inside(resolved, worktree) ? resolved : inWorktree && fileAt(inWorktree) && readFileSync(resolved).equals(readFileSync(inWorktree)) ? inWorktree : copy(resolved)
      return replacement + token.slice(candidate.length)
    })
    // 공통 지시서를 상대 경로(`.orch/specs/spec-common.md`)로 가리키면 워크트리에는 git 이 무시한 .orch/ 가 없어
    // worker 가 열지 못한다. 저장소 루트, 지시서 폴더 순으로 풀고, 못 풀면 지시서 폴더의 공통 지시서로 본다.
    contents = contents.replace(COMMON_RELATIVE, (token: string, lead: string, rel: string) => {
      const target = [join(root, rel), join(sourceDir, rel), join(sourceDir, 'spec-common.md')].find(fileAt)
      return target ? lead + copy(target) : token
    })
    if (document?.format === 'frontmatter') {
      const ref = document.meta.common
      const candidates = isAbsolute(ref) ? [ref] : [join(root, ref), join(sourceDir, ref)]
      const target = candidates
        .filter(fileAt)
        .map((file) => realpathSync(file))
        .find((file) => file !== real && (inside(file, root) || inside(file, sourceDir)))
      if (target) contents = updateSpecFrontmatter(contents, ['common'], copy(target))
    }
    writeFileSync(destination, contents)
    return destination
  }
  const common = join(sourceDir, 'spec-common.md')
  if (common !== source && fileAt(common)) copy(common)
  return copy(source)
}

// Task 의 첫 지시 줄에는 정리 명령이 찾는 원본 경로도 남긴다.
// 복사 실패는 worker 시작을 막지 않고 원본을 읽도록 돌린다.
export function workerSpecLine(line: string, spec: string, repo: string, worktree: string, warn: (message: string) => void): string {
  const source = realpathSync(spec)
  try {
    const copied = copyWorkerSpec(source, repo, worktree)
    return `${line.replace(source, copied)} 원본 지시서 경로(정리용): ${source}`
  } catch (e) {
    warn(`지시서 복사에 실패해 원본 경로로 띄운다: ${(e as Error).message}`)
    return line
  }
}
