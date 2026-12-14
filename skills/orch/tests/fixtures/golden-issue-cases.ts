// 이슈 만들기와 맡음의 고정 입력 사례. 같은 프로세스 갈래(golden-inproc.ts)로 돌아 gh() 호출 차례를 함께 남긴다.
// 사례마다 GitHub 포트 PR4 가 옮기는 gh 호출 경로를 하나 이상 지난다(docs/features/github-port/design.md 의 "PR4").
// 저장소 식별은 진짜 git 으로 origin 주소를 읽어서(multi-mac-policy.ts 의 repoIdentity) .git 폴더를 파일로 꾸민다.
import { createHash } from 'node:crypto'
import { claimBody } from '../../scripts/lib/distribution/claims.ts'
import type { Input } from './golden-run.ts'
import type { GoldenRule } from './golden-inproc.ts'
import { POLICY } from './multi-mac.ts'
import { loop } from './golden-loop-cases.ts'

const json = (value: unknown) => JSON.stringify(value) + '\n'
const SLUG = 'jon890/fos-skills'
const ISSUE = `https://github.com/${SLUG}/issues/7`
const FOLDER = 'docs/features/a'
const SPEC = '# 기능 A 를 만든다\n\n확인: 2026-12-07\n\n## 목표\n\n기능 A 의 목표 첫 문장이다. 둘째 문장이다.\n\n## 범위\n\n범위\n'
const SELF = { id: 'env-me-1', name: '개인 맥' }
const PEER = { id: 'env-peer-1', name: '회사 맥' }
const POLICY_FILE = 'home/.config/orch/peer-boundary.json'

const gitFiles: Record<string, string> = {
  'repo/.git/HEAD': 'ref: refs/heads/main\n',
  'repo/.git/config': '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/jon890/fos-skills.git\n',
  'repo/.git/objects/.keep': '',
  'repo/.git/refs/heads/.keep': '',
}

function base(items: unknown[], config: unknown, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...gitFiles,
    'repo/.orch/board.json': json({ items }),
    'repo/.orch/config.json': json(config),
    'repo/.orch/state/.keep': '',
    [POLICY_FILE]: json({ ...POLICY, self: SELF }),
    'words.txt': 'secret-word\n',
    ...extra,
  }
}

const env = { ORCH_PRIVATE_WORDS: '<TMP>/words.txt', ORCH_OUTPUT: 'short', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const repoFacts = { visibility: 'public', owner: { login: 'jon890', type: 'User' }, default_branch: 'main' }
const content = { content: Buffer.from(SPEC).toString('base64'), sha: createHash('sha1').update(SPEC).digest('hex') }
const featureItem = { id: 'feat-a', title: '기능 A', status: 'doing', feature: FOLDER, 'feature-repo': '<TMP>/repo', details: ['1. 기능 technical-design'] }

function issueCase(gh: GoldenRule[], config: unknown = { issues: { enabled: true, project: 'jon890/3' } }): Input {
  return { script: 'board/board-issue.ts', args: ['feat-a', '--repo', '<TMP>/repo'], files: base([featureItem], config), rules: { gh }, inproc: true, env }
}

const claimMarker = (login: string, mac: { id: string; name: string }) => ({ login, body: claimBody({ kind: 'claim', mac: mac.id, name: mac.name }, login) })

function claimCase(gh: GoldenRule[]): Input {
  const item = { id: 'feat-a', title: '기능 A', status: 'wait', issue: ISSUE }
  return { script: 'board/board-claim.ts', args: ['claim', 'feat-a', '--repo', '<TMP>/repo', '--board', '<TMP>/repo/.orch/board.json'], files: base([item], {}), rules: { gh }, inproc: true, env }
}

// 연결된 이슈의 항목이 done 이다. 느린 틱 한 번
function closeCase(gh: GoldenRule[]): Input {
  const url = `https://github.com/${SLUG}/issues/1`
  const item = { ...featureItem, status: 'done', 'merged-pr': '12', issue: url, claim: '맡음: jon890 / 개인 맥' }
  const record = { item: 'feat-a', feature: { repo: '<TMP>/repo', folder: FOLDER }, issue: url, token: 'token-1', state: 'linked', reason: null, specSha: content.sha, lastStatus: 'doing', mergedPrs: null, finalPr: null, missing: 0, project: 'none', request: null, linkedAt: '2026-11-09T00:00:00.000Z', createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z', source: 'explicit' }
  const input = loop(gh)
  input.args.push('--slow')
  Object.assign(input.files, base([item], { pipeline: { authors: ['me'] }, issues: { enabled: true } }, { 'repo/.orch/state/issues.json': json({ baseline: {}, items: { 'feat-a': record }, closures: {} }) }))
  input.env = env
  return input
}

// 이 맥의 넘김 장부에 다른 저장소(worktree 폴더)의 이슈를 연결한 끝나지 않은 줄이 하나 있다. 루프 한 틱.
// 이 저장소의 줄은 인계 기록이 없어 이슈를 묻기 전에 끝나므로 다른 저장소의 줄로 둔다
function ledgerCase(gh: GoldenRule[]): Input {
  const row = { instance: PEER.id, repo: '<TMP>/worktree', item: 'feat-a', issue: ISSUE, handoff: 'h-1', recordedAt: '2026-11-09T00:00:00.000Z' }
  const input = loop(gh)
  Object.assign(input.files, base([], { pipeline: { authors: ['me'] } }, { 'machine/distribute/ledger.json': json({ id: 'ledger', rows: [row] }) }))
  input.env = env
  return input
}

export function issueCases(): Record<string, Input> {
  const created = `https://github.com/${SLUG}/issues/1`
  const common: GoldenRule[] = [
    { args: ['api', `repos/${SLUG}`], stdout: json(repoFacts) },
    { args: ['api', `repos/${SLUG}/contents/${FOLDER}/spec.md?ref=main`], stdout: json(content) },
    { args: ['api', 'user'], stdout: 'jon890\n' },
  ]
  const claims: GoldenRule[] = [
    { args: ['api', `repos/${SLUG}/issues/1/comments`, '--paginate'], times: 1, stdout: '' },
    { args: ['api', `repos/${SLUG}/issues/1/comments`, '--paginate'], stdout: json({ id: 101, login: 'jon890', body: claimBody({ kind: 'claim', mac: SELF.id, name: SELF.name }, 'jon890') }) },
    { args: ['api', `repos/${SLUG}/collaborators/jon890/permission`], stdout: 'admin\n' },
    { args: ['api', `repos/${SLUG}/issues/1/comments`], stdout: '101\n' },
    { args: ['api', '-X', 'POST', `repos/${SLUG}/issues/1/assignees`], stdout: '1\n' },
  ]
  return {
    'issue-port/create': issueCase([
      ...common,
      { args: ['api', `repos/${SLUG}/issues?creator=jon890`], stdout: '' },
      { args: ['issue', 'create'], stdout: `${created}\n` },
      ...claims,
      { args: ['project', 'item-add'], stdout: json({ id: 'item' }) },
      { code: 1, stderr: 'unexpected\n' },
    ]),
    'issue-port/create-fails': issueCase([
      ...common,
      { args: ['api', `repos/${SLUG}/issues?creator=jon890`], stdout: '' },
      { args: ['issue', 'create'], code: 1, stderr: 'HTTP 403: Resource not accessible by integration\n' },
      { code: 1, stderr: 'unexpected\n' },
    ]),
    'issue-port/project-fails': issueCase([
      ...common,
      { args: ['api', `repos/${SLUG}/issues?creator=jon890`], stdout: '' },
      { args: ['issue', 'create'], stdout: `${created}\n` },
      ...claims,
      { args: ['project', 'item-add'], code: 1, stderr: 'project not found\n' },
      { code: 1, stderr: 'unexpected\n' },
    ]),
    // 느린 틱의 이슈 단계. 끝난 항목의 이슈에 완료 댓글을 달고 닫는다
    'issue-port/close': closeCase([
      { args: ['api', 'user'], stdout: 'jon890\n' },
      { args: ['api', `repos/${SLUG}`], stdout: json(repoFacts) },
      { args: ['api', `repos/${SLUG}/issues/1/comments`, '--paginate'], stdout: json({ id: 101, ...claimMarker('jon890', SELF) }) },
      { args: ['api', `repos/${SLUG}/collaborators/jon890/permission`], stdout: 'admin\n' },
      { args: ['api', `repos/${SLUG}/issues/1/comments`, '-f'], stdout: '102\n' },
      { args: ['api', `repos/${SLUG}/issues/1`], stdout: json({ number: 1, state: 'open', title: '기능 A', body: '' }) },
      { args: ['issue', 'close'], stdout: '' },
      { args: ['pr', 'list'], stdout: '[]\n' },
      { stdout: '[]\n' },
    ]),
    'claim-port/claim': claimCase([
      { args: ['api', 'user'], stdout: 'jon890\n' },
      { args: ['api', `repos/${SLUG}/issues/7/comments`, '--paginate'], times: 1, stdout: '' },
      { args: ['api', `repos/${SLUG}/issues/7/comments`, '--paginate'], stdout: json({ id: 101, ...claimMarker('jon890', SELF) }) },
      { args: ['api', `repos/${SLUG}/collaborators/jon890/permission`], stdout: 'admin\n' },
      { args: ['api', `repos/${SLUG}/issues/7/comments`], stdout: '101\n' },
      { args: ['api', '-X', 'POST', `repos/${SLUG}/issues/7/assignees`], stdout: '7\n' },
      { code: 1, stderr: 'unexpected\n' },
    ]),
    // 로그인 계정 조회가 시간 초과다
    'claim-port/user-timeout': claimCase([
      { args: ['api', 'user'], code: 124, timedOut: true },
      { code: 1, stderr: 'unexpected\n' },
    ]),
    // 분배 단계의 넘김 장부 끝내기. 이슈가 닫혔으면 그 줄을 끝낸다
    'distribute-port/issue-closed': ledgerCase([
      { args: ['api', `repos/${SLUG}/issues/7`], stdout: json({ number: 7, state: 'closed', title: '기능 A', body: '' }) },
      { args: ['pr', 'list'], stdout: '[]\n' },
      { stdout: '[]\n' },
    ]),
    // 이슈 조회가 실패하면 그 줄을 끝내지 않는다
    'distribute-port/issue-fails': ledgerCase([
      { args: ['api', `repos/${SLUG}/issues/7`], code: 1, stderr: 'HTTP 502: Bad Gateway\n' },
      { args: ['pr', 'list'], stdout: '[]\n' },
      { stdout: '[]\n' },
    ]),
    'claim-port/permission-fails': claimCase([
      { args: ['api', 'user'], stdout: 'jon890\n' },
      { args: ['api', `repos/${SLUG}/issues/7/comments`, '--paginate'], stdout: json({ id: 101, ...claimMarker('peer-login', PEER) }) },
      { args: ['api', `repos/${SLUG}/collaborators/peer-login/permission`], code: 1, stderr: 'HTTP 502: Bad Gateway\n' },
      { code: 1, stderr: 'unexpected\n' },
    ]),
  }
}
