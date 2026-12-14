// orch init 테스트(init-propose.spec.ts, init-apply.spec.ts)의 임시 저장소와 대역 gh.
// 저장소는 origin(github.com/o/r)과 origin/HEAD(main)를 갖지만 네트워크에 닿지 않는다. gh 는 GH 환경 변수의 대역 스크립트다.
// 대역 gh 의 응답은 FAKE_RULES 로 정한다. 체크 이름의 JSON 배열이면 그 목록, plan 이면 요금제 제한 403, fail 이면 일반 실패다.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

export const SCRIPTS = fileURLToPath(new URL('../../scripts', import.meta.url))
export const BIN = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
export const SCRIPT = fileURLToPath(new URL('../../scripts/init/orch-init.ts', import.meta.url))
export const TEMPLATE = fileURLToPath(new URL('../../templates/spec-common.md', import.meta.url))

const made: string[] = []
export function cleanupRepos(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
}

const FAKE_GH = `#!/usr/bin/env node
const mode = process.env.FAKE_RULES ?? '[]'
require('node:fs').appendFileSync(process.env.FAKE_GH_LOG, process.argv.slice(2).join(' ') + '\\n')
if (mode === 'plan') { process.stderr.write('gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)'); process.exit(1) }
if (mode === 'fail') { process.stderr.write('HTTP 401: Bad credentials'); process.exit(1) }
process.stdout.write(mode + '\\n')
`

export type Repo = { dir: string; gh: string; log: string; tmp: string }

// files 는 저장소 상대경로에서 내용으로 가는 객체다. 모두 커밋해 Git 이 추적하게 한다
export function makeRepo(files: Record<string, string>, opts: { orch?: { config?: unknown; spec?: string } } = {}): Repo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orch-init-')))
  made.push(root)
  const dir = join(root, 'repo')
  const tmp = join(root, 'tmp')
  mkdirSync(dir)
  mkdirSync(tmp)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: { ...process.env, ...GIT_ISOLATION }, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  for (const [file, text] of Object.entries({ 'README.md': '# 저장소\n', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init')
  git('remote', 'add', 'origin', 'https://github.com/o/r.git')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  if (opts.orch) {
    mkdirSync(join(dir, '.orch', 'specs'), { recursive: true })
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '/.orch/\n')
    if (opts.orch.config !== undefined) writeFileSync(join(dir, '.orch', 'config.json'), `${JSON.stringify(opts.orch.config, null, 2)}\n`)
    if (opts.orch.spec !== undefined) writeFileSync(join(dir, '.orch', 'specs', 'spec-common.md'), opts.orch.spec)
  }
  const gh = join(root, 'fake-gh.cjs')
  writeFileSync(gh, FAKE_GH)
  chmodSync(gh, 0o755)
  return { dir, gh, log: join(root, 'gh.log'), tmp }
}

export function initEnv(repo: Repo, rules: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...GIT_ISOLATION,
    GH: repo.gh,
    FAKE_RULES: rules,
    FAKE_GH_LOG: repo.log,
    ORCH_OUTPUT: '',
    CLAUDE_CONFIG_DIR: join(repo.tmp, 'no-profile'),
    SPEC_TEMPLATE: TEMPLATE,
  }
  delete env.ORCH_DIR
  return env
}

// 진입점(bin/orch.ts)을 거쳐 orch init 을 부른다
export function orchInit(repo: Repo, args: string[], rules = '[]') {
  return spawnSync(process.execPath, [BIN, 'init', ...args], { cwd: repo.dir, env: { ...initEnv(repo, rules), ORCH_SCRIPTS_DIR: SCRIPTS }, encoding: 'utf8' })
}

// 스크립트를 바로 부른다. 진입점의 문맥 채우기와 참고 파일 확인을 건너뛰어 빠르다
export function initScript(repo: Repo, args: string[], rules = '[]') {
  return spawnSync(process.execPath, [SCRIPT, '--repo', repo.dir, ...args], { cwd: repo.dir, env: initEnv(repo, rules), encoding: 'utf8' })
}

export function readMaybe(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// 제안을 확인 파일 초안으로 받아 고친 뒤 파일로 쓴다
export function draftWith(repo: Repo, rules: string, edit: (draft: Record<string, any>) => void): string {
  const file = join(repo.tmp, `confirm-${Math.random().toString(36).slice(2)}.json`)
  const done = initScript(repo, ['--out', file], rules)
  if (done.status !== 0) throw new Error(done.stderr)
  const draft = JSON.parse(readFileSync(file, 'utf8'))
  edit(draft)
  writeFileSync(file, JSON.stringify(draft))
  return file
}

export function trackedChanges(repo: Repo): string {
  return spawnSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' }).stdout
}
