import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { integrationRules } from '../scripts/core/integration-evidence.ts'
import { acceptsVerifiedCommit, baseMergesOnly, featureBranch, featureLoopRequested, planDeletionOnly } from '../scripts/lib/pr/feature-evidence.ts'
import { recordLaunch } from '../scripts/lib/launch/launched.ts'
import { GIT_ISOLATION } from '../../../modules/testkit/git.ts'

test('dispatch 지시서를 우선 보고 기록이 없을 때만 브랜치 지시서를 모은다', (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'feature-branch-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  spawnSync('git', ['init', '-q', repo])
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const loop = join(specs, 'spec-loop.md')
  const docs = join(specs, 'spec-docs.md')
  writeFileSync(loop, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n')
  writeFileSync(docs, '브랜치: `feat/test`\n## 할 일\n루프 없이: 문서 정정\n')
  assert.equal(featureBranch(repo, 'feat/test'), true)
  // 오래된 계획 지시서와 새 문서 지시서를 함께 보아도 구현 PR 로 분류하지 않는다.
  writeFileSync(loop, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n구현과 PR 은 코디네이터가 새 지시서로 맡긴다.\n')
  recordLaunch(repo, { dispatch: 'old', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: loop })
  utimesSync(join(repo, '.orch/state/launched-workers/old.json'), 1, 1)
  recordLaunch(repo, { dispatch: 'new', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: docs })
  assert.equal(featureBranch(repo, 'feat/test'), false)
  writeFileSync(docs, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n')
  assert.equal(featureBranch(repo, 'feat/test'), true)
  // 계획 전용 지시서는 구현 PR 의 완료 근거를 요구하지 않는다.
  writeFileSync(docs, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n구현과 PR 은 코디네이터가 새 지시서로 맡긴다.\n')
  assert.equal(featureBranch(repo, 'feat/test'), false)
  rmSync(join(repo, '.orch/state/launched-workers'), { recursive: true })
  writeFileSync(loop, readFileSync(docs, 'utf8'))
  assert.equal(featureBranch(repo, 'feat/test'), false)
})
test('구현 dispatch 뒤에 후속·충돌 해소 dispatch 가 붙어도 기능 PR 판정을 유지한다', (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'feature-followup-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  spawnSync('git', ['init', '-q', repo])
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const implementation = join(specs, 'spec-implementation.md')
  const followup = join(specs, 'spec-followup.md')
  writeFileSync(implementation, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n')
  recordLaunch(repo, { dispatch: 'implementation', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: implementation })
  utimesSync(join(repo, '.orch/state/launched-workers/implementation.json'), 1, 1)
  for (const reason of ['후속 지적 반영', '기준 브랜치와 충돌 해소']) {
    writeFileSync(followup, `브랜치: \`feat/test\`\n## 할 일\n루프 없이: ${reason}\n`)
    recordLaunch(repo, { dispatch: 'followup', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: followup })
    assert.equal(featureBranch(repo, 'feat/test'), true)
  }
})
test('실제 계획 전용 지시서 문구는 기록 유무와 관계없이 구현 PR 에서 제외한다', (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'feature-plan-only-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  spawnSync('git', ['init', '-q', repo])
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const spec = join(specs, 'spec-plan.md')
  const handoff = '구현과 PR 은 코디네이터가 계획을 보고 새 지시서로 띄운다.'
  for (const permission of [`이 지시서는 계획까지만 맡는다. ${handoff}`, handoff]) {
    const body = `브랜치: \`feat/test\`\n허락: ${permission}\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n`
    writeFileSync(spec, body)
    assert.equal(featureBranch(repo, 'feat/test'), false)
    recordLaunch(repo, { dispatch: 'plan', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec })
    assert.equal(featureBranch(repo, 'feat/test'), false)
    rmSync(join(repo, '.orch/state/launched-workers'), { recursive: true })
  }
  writeFileSync(spec, `브랜치: \`feat/test\`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n\n\`\`\`md\n${handoff}\n\`\`\`\n`)
  assert.equal(featureBranch(repo, 'feat/test'), true)
})
test('branch 없는 옛 기록을 워크트리로 찾고, 누락되거나 다른 브랜치로 바뀐 지시서는 제외한다', (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'feature-record-fallback-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  spawnSync('git', ['init', '-q', '-b', 'feat/test', repo])
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const fallback = join(specs, 'spec-fallback.md')
  const linked = join(repo, 'linked.md')
  const implementation = '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n'
  writeFileSync(fallback, '브랜치: `feat/test`\n## 할 일\n루프 없이: 문서 정정\n')
  writeFileSync(linked, implementation)
  assert.equal(featureBranch(repo, 'feat/test'), false)
  recordLaunch(repo, { dispatch: 'legacy', worktree: repo, terminal: null, run: null, spec: linked })
  assert.equal(featureBranch(repo, 'feat/test'), true)
  writeFileSync(linked, implementation.replace('feat/test', 'feat/other'))
  assert.equal(featureBranch(repo, 'feat/test'), false)
  rmSync(linked)
  assert.equal(featureBranch(repo, 'feat/test'), false)
  writeFileSync(fallback, implementation)
  assert.equal(featureBranch(repo, 'feat/test'), true)
})
test('기능 지시의 첫 줄만 보고 예시와 다른 절은 무시한다', () => {
  for (const heading of ['## 할 일', '## 할 일 · 후속']) {
    for (const prefix of ['', '- ', '1. ', '2) ', '- [ ] ', '* [x] ']) {
      assert.equal(featureLoopRequested(`${heading}\n\n${prefix}**루프를 쓴다(스펙: 새로 쓴다)**\n`), true)
    }
  }
  assert.equal(featureLoopRequested('## 할 일\n루프 없이: 오타\n## 참고\n루프를 쓴다(스펙: a)'), false)
  assert.equal(featureLoopRequested('```md\n## 할 일\n루프를 쓴다(스펙: a)\n```'), false)
})

// 검증 커밋 뒤 base 를 합친 merge 커밋만 있는 HEAD(update-branch 가 만든 꼴)를 임시 git 저장소로 본다.
// origin/main 은 refs/remotes/origin/main 을 직접 두어 흉내 낸다.
describe('baseMergesOnly', () => {
  let tmp = ''
  const env = {
    ...process.env,
    ...GIT_ISOLATION,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  }
  const git = (...args: string[]): string => {
    const done = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8', env })
    assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const commit = (name: string, body: string): string => {
    writeFileSync(join(tmp, name), body)
    git('add', '-A')
    git('commit', '-q', '-m', name)
    return git('rev-parse', 'HEAD')
  }
  // main 에 커밋을 더하고 origin/main 을 그 커밋으로 둔다
  const advanceMain = (name: string): string => {
    git('checkout', '-q', 'main')
    const sha = commit(name, `${name}\n`)
    git('update-ref', 'refs/remotes/origin/main', sha)
    git('checkout', '-q', 'feat')
    return sha
  }
  const mergeMain = (): string => {
    git('merge', '-q', '--no-ff', '--no-edit', 'main')
    return git('rev-parse', 'HEAD')
  }
  const addPlan = (name = 'plan1-a'): string => {
    mkdirSync(join(tmp, `tasks/${name}`), { recursive: true })
    writeFileSync(join(tmp, `tasks/${name}/index.json`), JSON.stringify({ name, phases: [{ file: 'phase-01.md' }] }))
    writeFileSync(join(tmp, `tasks/${name}/phase-01.md`), 'plan\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'plan')
    return git('rev-parse', 'HEAD')
  }

  let verified = ''
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lib-feature-evidence-')))
    git('init', '-q', '-b', 'main')
    git('update-ref', 'refs/remotes/origin/main', commit('a.txt', 'a\n'))
    git('checkout', '-q', '-b', 'feat')
    verified = commit('feat.txt', 'feat\n')
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  test('base 를 합친 merge 만 더한 HEAD 는 검증 커밋을 받아들인다. 두 번 합쳐도 같다', () => {
    advanceMain('b.txt')
    const once = mergeMain()
    assert.equal(baseMergesOnly(tmp, once, verified, 'main'), true)
    advanceMain('c.txt')
    const twice = mergeMain()
    assert.equal(baseMergesOnly(tmp, twice, verified, 'main'), true)
  })

  test('검증 뒤 양쪽에서 base 만 합쳤으면 바깥 merge 의 트리를 확인해 기존 검증을 받는다', () => {
    advanceMain('b.txt')
    const queued = mergeMain()
    git('branch', 'queued', queued)
    git('reset', '-q', '--hard', verified)
    advanceMain('c.txt')
    const local = mergeMain()
    git('merge', '-q', '--no-ff', '--no-edit', 'queued')
    const joined = git('rev-parse', 'HEAD')
    git('remote', 'add', 'origin', '.')
    assert.equal(baseMergesOnly(tmp, joined, verified, 'main'), true)

    git('reset', '-q', '--hard', local)
    git('merge', '-q', '--no-ff', '--no-commit', 'queued')
    const edited = commit('feat.txt', 'changed in outer merge\n')
    assert.equal(baseMergesOnly(tmp, edited, verified, 'main'), false)

    git('checkout', '-q', 'queued')
    commit('more.txt', 'unverified\n')
    git('checkout', '-q', 'feat')
    git('reset', '-q', '--hard', local)
    git('merge', '-q', '--no-ff', '--no-edit', 'queued')
    const unverified = git('rev-parse', 'HEAD')
    assert.equal(baseMergesOnly(tmp, unverified, verified, 'main'), false)
  })

  test('검증 뒤 코드 커밋, merge 커밋에 더한 변경, base 밖 브랜치의 merge 는 받아들이지 않는다', () => {
    advanceMain('b.txt')
    mergeMain()
    const code = commit('more.txt', 'more\n')
    assert.equal(baseMergesOnly(tmp, code, verified, 'main'), false)

    git('reset', '-q', '--hard', verified)
    git('merge', '-q', '--no-ff', '--no-commit', 'main')
    writeFileSync(join(tmp, 'feat.txt'), 'changed in merge\n')
    git('add', '-A')
    git('commit', '-q', '--no-edit')
    const edited = git('rev-parse', 'HEAD')
    assert.equal(baseMergesOnly(tmp, edited, verified, 'main'), false)

    git('reset', '-q', '--hard', verified)
    git('checkout', '-q', '-b', 'side', 'main')
    commit('side.txt', 'side\n')
    git('checkout', '-q', 'feat')
    git('merge', '-q', '--no-ff', '--no-edit', 'side')
    const side = git('rev-parse', 'HEAD')
    assert.equal(baseMergesOnly(tmp, side, verified, 'main'), false)
  })

  // 계약 머리 자동 합치기(lib/pr/contract-merge.ts)가 만든 꼴. 계약 파일 충돌만 푼 merge 는 resolved 를 줄 때만 받아들인다
  test('resolved 에 맞는 파일의 충돌만 푼 merge 는 resolved 를 줄 때만 받아들인다', () => {
    git('reset', '-q', '--hard', verified)
    commit('api.yaml', 'version: feat\n')
    const featHead = git('rev-parse', 'HEAD')
    git('checkout', '-q', 'main')
    git('update-ref', 'refs/remotes/origin/main', commit('api.yaml', 'version: main\n'))
    git('checkout', '-q', 'feat')
    const resolve = (extra?: [string, string]): string => {
      git('reset', '-q', '--hard', featHead)
      spawnSync('git', ['-C', tmp, 'merge', '-q', '--no-ff', '--no-commit', 'main'], { env })
      writeFileSync(join(tmp, 'api.yaml'), 'version: both\n')
      if (extra) writeFileSync(join(tmp, extra[0]), extra[1])
      git('add', '-A')
      git('commit', '-q', '-m', 'merge')
      return git('rev-parse', 'HEAD')
    }
    const merged = resolve()
    const contracts = /^api\.yaml$/
    assert.equal(baseMergesOnly(tmp, merged, featHead, 'main'), false)
    assert.equal(baseMergesOnly(tmp, merged, featHead, 'main', contracts), true)
    // 충돌하지 않은 파일까지 merge 커밋에서 고쳤으면 받아들이지 않는다
    const edited = resolve(['feat.txt', 'changed in merge\n'])
    assert.equal(baseMergesOnly(tmp, edited, featHead, 'main', contracts), false)
    // 충돌 파일이 resolved 밖이면 받아들이지 않는다
    assert.equal(baseMergesOnly(tmp, merged, featHead, 'main', /^other\.yaml$/), false)
  })

  // 통합 테스트 규칙의 paths 밖만 바꾼 커밋(사용자 결정 2026-12-01). unwatched 를 줄 때만 받는다
  test('감시 경로 밖만 바꾼 커밋은 unwatched 를 줄 때 base merge 와 섞여도 받고, 감시 경로를 바꾸면 거부한다', () => {
    const unwatched = (file: string): boolean => !file.startsWith('modules/')
    mkdirSync(join(tmp, 'docs'), { recursive: true })
    commit('docs/a.md', 'doc\n')
    advanceMain('b.txt')
    mergeMain()
    const docsHead = commit('docs/b.md', 'doc2\n')
    assert.equal(baseMergesOnly(tmp, docsHead, verified, 'main'), false)
    assert.equal(baseMergesOnly(tmp, docsHead, verified, 'main', null, unwatched), true)

    mkdirSync(join(tmp, 'modules/core'), { recursive: true })
    const code = commit('modules/core/A.kt', 'code\n')
    assert.equal(baseMergesOnly(tmp, code, verified, 'main', null, unwatched), false)
    const docsAfterCode = commit('docs/c.md', 'doc3\n')
    assert.equal(baseMergesOnly(tmp, docsAfterCode, verified, 'main', null, unwatched), false)

    // 감시 경로의 파일을 지우거나 감시 경로 밖으로 옮겨도 감시 경로 변경이다
    git('reset', '-q', '--hard', verified)
    mkdirSync(join(tmp, 'modules/core'), { recursive: true })
    const withCode = commit('modules/core/B.kt', 'code\n')
    git('mv', 'modules/core/B.kt', 'docs-B.kt')
    git('commit', '-q', '-m', 'move out')
    assert.equal(baseMergesOnly(tmp, git('rev-parse', 'HEAD'), withCode, 'main', null, unwatched), false)

    // 따옴표가 든 경로도 인용되지 않은 원래 이름으로 본다
    git('reset', '-q', '--hard', verified)
    mkdirSync(join(tmp, 'modules/core'), { recursive: true })
    const quoted = commit('modules/core/A".kt', 'code\n')
    assert.equal(baseMergesOnly(tmp, quoted, verified, 'main', null, unwatched), false)
  })

  test('acceptsVerifiedCommit 은 통합 테스트 규칙의 paths 로 감시 경로를 정한다', () => {
    const rules = integrationRules({ queue: { integration_tests: [{ paths: 'modules/<모듈>/**', command: 'make it-<모듈>' }] } })
    mkdirSync(join(tmp, 'docs'), { recursive: true })
    const docs = commit('docs/a.md', 'doc\n')
    assert.equal(acceptsVerifiedCommit(tmp, docs, verified, 'main'), false)
    assert.equal(acceptsVerifiedCommit(tmp, docs, verified, 'main', { rules }), true)
    mkdirSync(join(tmp, 'modules/core'), { recursive: true })
    const code = commit('modules/core/A.kt', 'code\n')
    assert.equal(acceptsVerifiedCommit(tmp, code, verified, 'main', { rules }), false)
  })

  test('HEAD 가 검증 커밋 자신이거나 모르는 커밋이면 false 다', () => {
    assert.equal(baseMergesOnly(tmp, verified, verified, 'main'), false)
    assert.equal(baseMergesOnly(tmp, 'f'.repeat(40), verified, 'main'), false)
  })

  test('검증 커밋 뒤 index 가 확인되는 계획 폴더를 통째로 삭제한 커밋은 받는다', () => {
    const plan = addPlan()
    git('rm', '-qr', 'tasks/plan1-a')
    git('commit', '-q', '-m', 'remove completed plan')
    const head = git('rev-parse', 'HEAD')
    assert.equal(planDeletionOnly(tmp, head, plan, 'main'), true)
  })

  test('다른 문서, 다른 계획, 일부 파일을 함께 지우면 계획 삭제 예외를 거부한다', () => {
    const plan = addPlan()
    git('rm', '-qr', 'tasks/plan1-a')
    writeFileSync(join(tmp, 'docs.md'), 'outside plan\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'remove plan and add doc')
    assert.equal(planDeletionOnly(tmp, git('rev-parse', 'HEAD'), plan, 'main'), false)

    git('checkout', '-q', 'main')
    mkdirSync(join(tmp, 'tasks/plan2-b'), { recursive: true })
    writeFileSync(join(tmp, 'tasks/plan2-b/index.json'), JSON.stringify({ name: 'plan2-b', phases: [{ file: 'phase-01.md' }] }))
    writeFileSync(join(tmp, 'tasks/plan2-b/phase-01.md'), 'other plan\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'base plan')
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'))
    git('checkout', '-q', '-b', 'feat-other-plan', 'main')
    const withRequestedPlan = addPlan()
    git('rm', '-qr', 'tasks/plan2-b')
    git('commit', '-q', '-m', 'remove a different plan')
    assert.equal(planDeletionOnly(tmp, git('rev-parse', 'HEAD'), withRequestedPlan, 'main'), false)

    git('checkout', '-q', '--detach', plan)
    git('rm', 'tasks/plan1-a/phase-01.md')
    git('commit', '-q', '-m', 'remove part of plan')
    assert.equal(planDeletionOnly(tmp, git('rev-parse', 'HEAD'), plan, 'main'), false)
  })
})
