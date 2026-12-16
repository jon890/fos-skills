import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { integrationRules } from '../../core/integration-evidence.ts'
import { acceptsVerifiedCommit, baseMergesOnly, featureBranch, featureLoopRequested, planDeletionOnly } from './feature-evidence.ts'
import { recordLaunch } from '../launch/launched.ts'
import { withRun, type Runner } from '../proc.ts'

function branchFixture(t: TestContext) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'feature-branch-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const runner: Runner = (argv) => {
    const args = argv.slice(3).join(' ')
    if (args === 'worktree list --porcelain') return reply(0, `worktree ${repo}\nbranch refs/heads/feat/test\n\n`)
    if (args === 'rev-parse --path-format=absolute --git-common-dir') return reply(0, `${repo}/.git\n`)
    if (args === 'rev-parse --git-dir') return reply(128)
    throw new Error(`예상하지 않은 Git 호출: ${argv.join(' ')}`)
  }
  const branch = () => withRun(runner, () => featureBranch(repo, 'feat/test'))
  const addLaunch = (launch: Parameters<typeof recordLaunch>[1]) => withRun(runner, () => recordLaunch(repo, launch))
  return { repo, branch, addLaunch }
}

function reply(code: number, stdout = '') {
  return { code, stdout, stderr: '', timedOut: false }
}

test('dispatch 지시서를 우선 보고 기록이 없을 때만 브랜치 지시서를 모은다', (t) => {
  const { repo, branch, addLaunch } = branchFixture(t)
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const loop = join(specs, 'spec-loop.md')
  const docs = join(specs, 'spec-docs.md')
  writeFileSync(loop, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n')
  writeFileSync(docs, '브랜치: `feat/test`\n## 할 일\n루프 없이: 문서 정정\n')
  assert.equal(branch(), true)
  // 오래된 계획 지시서와 새 문서 지시서를 함께 보아도 구현 PR 로 분류하지 않는다.
  writeFileSync(loop, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n구현과 PR 은 코디네이터가 새 지시서로 맡긴다.\n')
  addLaunch({ dispatch: 'old', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: loop })
  utimesSync(join(repo, '.orch/state/launched-workers/old.json'), 1, 1)
  addLaunch({ dispatch: 'new', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: docs })
  assert.equal(branch(), false)
  writeFileSync(docs, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n')
  assert.equal(branch(), true)
  // 계획 전용 지시서는 구현 PR 의 완료 근거를 요구하지 않는다.
  writeFileSync(docs, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n구현과 PR 은 코디네이터가 새 지시서로 맡긴다.\n')
  assert.equal(branch(), false)
  rmSync(join(repo, '.orch/state/launched-workers'), { recursive: true })
  writeFileSync(loop, readFileSync(docs, 'utf8'))
  assert.equal(branch(), false)
})
test('구현 dispatch 뒤에 후속·충돌 해소 dispatch 가 붙어도 기능 PR 판정을 유지한다', (t) => {
  const { repo, branch, addLaunch } = branchFixture(t)
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const implementation = join(specs, 'spec-implementation.md')
  const followup = join(specs, 'spec-followup.md')
  writeFileSync(implementation, '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n')
  addLaunch({ dispatch: 'implementation', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: implementation })
  utimesSync(join(repo, '.orch/state/launched-workers/implementation.json'), 1, 1)
  for (const reason of ['후속 지적 반영', '기준 브랜치와 충돌 해소']) {
    writeFileSync(followup, `브랜치: \`feat/test\`\n## 할 일\n루프 없이: ${reason}\n`)
    addLaunch({ dispatch: 'followup', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec: followup })
    assert.equal(branch(), true)
  }
})
test('실제 계획 전용 지시서 문구는 기록 유무와 관계없이 구현 PR 에서 제외한다', (t) => {
  const { repo, branch, addLaunch } = branchFixture(t)
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const spec = join(specs, 'spec-plan.md')
  const handoff = '구현과 PR 은 코디네이터가 계획을 보고 새 지시서로 띄운다.'
  for (const permission of [`이 지시서는 계획까지만 맡는다. ${handoff}`, handoff]) {
    const body = `브랜치: \`feat/test\`\n허락: ${permission}\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n`
    writeFileSync(spec, body)
    assert.equal(branch(), false)
    addLaunch({ dispatch: 'plan', branch: 'feat/test', worktree: repo, terminal: null, run: null, spec })
    assert.equal(branch(), false)
    rmSync(join(repo, '.orch/state/launched-workers'), { recursive: true })
  }
  writeFileSync(spec, `브랜치: \`feat/test\`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n\n\`\`\`md\n${handoff}\n\`\`\`\n`)
  assert.equal(branch(), true)
})
test('branch 없는 옛 기록을 워크트리로 찾고, 누락되거나 다른 브랜치로 바뀐 지시서는 제외한다', (t) => {
  const { repo, branch, addLaunch } = branchFixture(t)
  const specs = join(repo, '.orch/specs')
  mkdirSync(specs, { recursive: true })
  const fallback = join(specs, 'spec-fallback.md')
  const linked = join(repo, 'linked.md')
  const implementation = '브랜치: `feat/test`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n'
  writeFileSync(fallback, '브랜치: `feat/test`\n## 할 일\n루프 없이: 문서 정정\n')
  writeFileSync(linked, implementation)
  assert.equal(branch(), false)
  addLaunch({ dispatch: 'legacy', worktree: repo, terminal: null, run: null, spec: linked })
  assert.equal(branch(), true)
  writeFileSync(linked, implementation.replace('feat/test', 'feat/other'))
  assert.equal(branch(), false)
  rmSync(linked)
  assert.equal(branch(), false)
  writeFileSync(fallback, implementation)
  assert.equal(branch(), true)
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

// Git 이 반환한 커밋 부모, 트리, 변경 경로만 준비한다.
const cleanTree = 'a'.repeat(40)
const editedTree = 'b'.repeat(40)
const originMain = 'refs/remotes/origin/main'

type Commit = {
  parents: string[]
  tree?: string
  files?: string[]
}

function history(commits: Record<string, Commit>, options: { base?: string[]; conflicts?: string[]; resolvedFiles?: string[] } = {}) {
  const runner: Runner = (argv) => {
    const [binary, flag, repo, command, ...args] = argv
    assert.equal(binary, 'git')
    assert.equal(flag, '-C')
    switch (command) {
      case 'rev-parse':
        if (args.join(' ') === '--path-format=absolute --git-common-dir') return reply(0, `${repo}/.git\n`)
        assert.match(args[0], /\^\{tree\}$/)
        return reply(0, commits[args[0].replace(/\^\{tree\}$/, '')].tree ?? cleanTree)
      case 'rev-list': {
        assert.deepEqual(args.slice(0, 3), ['--parents', '-n', '1'])
        const commit = commits[args[3]]
        return commit ? reply(0, [args[3], ...commit.parents].join(' ')) : reply(128)
      }
      case 'merge-base':
        assert.deepEqual([args[0], args[2]], ['--is-ancestor', originMain])
        return reply(options.base?.includes(args[1]) ? 0 : 1)
      case 'merge-tree':
        assert.deepEqual(args.slice(0, 3), ['--write-tree', '--name-only', '--no-messages'])
        return options.conflicts ? reply(1, [cleanTree, ...options.conflicts].join('\n')) : reply(0, cleanTree)
      case 'diff':
        if (args[2] === '-z') {
          assert.deepEqual(args.slice(0, 3), ['--name-only', '--no-renames', '-z'])
          assert.equal(args[3], commits[args[4]].parents[0])
          return reply(0, (commits[args[4]].files ?? []).join('\0') + '\0')
        }
        assert.deepEqual(args, ['--name-only', '--no-renames', cleanTree, editedTree])
        return reply(0, options.resolvedFiles?.join('\n'))
    }
    throw new Error(`예상하지 않은 Git 호출: ${argv.join(' ')}`)
  }
  return runner
}

const unwatched = (file: string): boolean => !file.startsWith('modules/')

describe('baseMergesOnly', () => {
  test('base 를 한 번 또는 두 번 합친 HEAD 는 기존 검증을 받아들인다', () => {
    const runner = history({ once: { parents: ['verified', 'base1'] }, twice: { parents: ['once', 'base2'] } }, { base: ['base1', 'base2'] })
    for (const head of ['once', 'twice'])
      assert.equal(
        withRun(runner, () => baseMergesOnly('.', head, 'verified', 'main')),
        true,
        head,
      )
  })

  test('검증 뒤 양쪽에서 base 만 합쳤으면 바깥 merge 의 트리까지 확인해 기존 검증을 받는다', () => {
    const runner = history(
      {
        queued: { parents: ['verified', 'base1'] },
        local: { parents: ['verified', 'base2'] },
        joined: { parents: ['local', 'queued'] },
        edited: { parents: ['local', 'queued'], tree: editedTree },
        unverified: { parents: ['queued'], files: ['more.txt'] },
        joinedUnverified: { parents: ['local', 'unverified'] },
      },
      { base: ['base1', 'base2'] },
    )
    withRun(runner, () => {
      assert.equal(baseMergesOnly('.', 'joined', 'verified', 'main'), true)
      for (const head of ['edited', 'joinedUnverified']) assert.equal(baseMergesOnly('.', head, 'verified', 'main'), false, head)
    })
  })

  test('검증 뒤 코드 커밋, merge 에 더한 변경, base 밖 브랜치의 merge 는 거부한다', () => {
    const runner = history(
      {
        merged: { parents: ['verified', 'base'] },
        code: { parents: ['merged'] },
        edited: { parents: ['verified', 'base'], tree: editedTree },
        mergedSide: { parents: ['verified', 'side'] },
        side: { parents: ['base'] },
      },
      { base: ['base'] },
    )
    for (const head of ['code', 'edited', 'mergedSide'])
      assert.equal(
        withRun(runner, () => baseMergesOnly('.', head, 'verified', 'main')),
        false,
        head,
      )
  })

  test('계약 파일 충돌만 푼 merge 는 그 파일이 해결 규칙에 맞을 때만 받아들인다', () => {
    const parents = { merge: { parents: ['verified', 'base'], tree: editedTree } }
    const conflicts = ['api.yaml']
    const runner = history(parents, { base: ['base'], conflicts, resolvedFiles: ['api.yaml'] })
    assert.equal(
      withRun(runner, () => baseMergesOnly('.', 'merge', 'verified', 'main')),
      false,
    )
    assert.equal(
      withRun(runner, () => baseMergesOnly('.', 'merge', 'verified', 'main', /^api\.yaml$/)),
      true,
    )
    assert.equal(
      withRun(runner, () => baseMergesOnly('.', 'merge', 'verified', 'main', /^other\.yaml$/)),
      false,
    )
    const edited = history(parents, { base: ['base'], conflicts, resolvedFiles: ['api.yaml', 'feat.txt'] })
    assert.equal(
      withRun(edited, () => baseMergesOnly('.', 'merge', 'verified', 'main', /^api\.yaml$/)),
      false,
    )
  })

  test('감시 밖 변경은 base merge 와 섞여도 받고 감시 경로가 끼면 거부한다', () => {
    const runner = history(
      {
        docsBefore: { parents: ['verified'], files: ['docs/a.md'] },
        merged: { parents: ['docsBefore', 'base'] },
        docsHead: { parents: ['merged'], files: ['docs/b.md'] },
        code: { parents: ['docsHead'], files: ['modules/core/A.kt'] },
        docsAfter: { parents: ['code'], files: ['docs/c.md'] },
        moved: { parents: ['verified'], files: ['modules/core/B.kt', 'docs-B.kt'] },
        quoted: { parents: ['verified'], files: ['modules/core/A".kt'] },
      },
      { base: ['base'] },
    )
    withRun(runner, () => {
      assert.equal(baseMergesOnly('.', 'docsHead', 'verified', 'main'), false)
      assert.equal(baseMergesOnly('.', 'docsHead', 'verified', 'main', null, unwatched), true)
      for (const head of ['code', 'docsAfter', 'moved', 'quoted']) assert.equal(baseMergesOnly('.', head, 'verified', 'main', null, unwatched), false, head)
    })
  })

  test('검증 커밋 판정은 통합 테스트 규칙의 paths 로 감시 경로를 정한다', (t) => {
    const { repo } = branchFixture(t)
    const rules = integrationRules({ queue: { integration_tests: [{ paths: 'modules/<모듈>/**', command: 'make it-<모듈>' }] } })
    const runner = history({
      docs: { parents: ['verified'], files: ['docs/a.md'] },
      code: { parents: ['docs'], files: ['modules/core/A.kt'] },
    })
    withRun(
      (argv) => {
        if (argv[3] === 'merge-base' && argv[4] === originMain) return reply(128)
        return runner(argv)
      },
      () => {
        assert.equal(acceptsVerifiedCommit(repo, 'docs', 'verified', 'main'), false)
        assert.equal(acceptsVerifiedCommit(repo, 'docs', 'verified', 'main', { rules }), true)
        assert.equal(acceptsVerifiedCommit(repo, 'code', 'verified', 'main', { rules }), false)
      },
    )
  })

  test('HEAD 가 검증 커밋 자신이거나 모르는 커밋이면 거부한다', () => {
    const runner = history({})
    assert.equal(
      withRun(runner, () => baseMergesOnly('.', 'verified', 'verified', 'main')),
      false,
    )
    assert.equal(
      withRun(runner, () => baseMergesOnly('.', 'unknown', 'verified', 'main')),
      false,
    )
  })
})

describe('planDeletionOnly', () => {
  const folder = 'tasks/plan1-a'
  const index = `${folder}/index.json`
  const phase = `${folder}/phase-01.md`
  const allDeleted = `D\t${index}\nD\t${phase}`
  const planIndex = JSON.stringify({ name: 'plan1-a', phases: [{ file: 'phase-01.md' }] })

  function check(changes: string) {
    const outputs = new Map([
      [`merge-base ${originMain} verified`, 'base'],
      ['-c core.quotepath=false diff --no-renames --name-status base verified', `A\t${index}\nA\t${phase}`],
      [`show verified:${index}`, planIndex],
      ['rev-list --parents -n 1 head', 'head verified'],
      ['-c core.quotepath=false diff --no-renames --name-status verified head', changes],
      [`ls-tree -r --name-only verified -- ${folder}`, `${index}\n${phase}`],
    ])
    return withRun(
      (argv) => {
        const command = argv.slice(3).join(' ')
        assert.ok(outputs.has(command), command)
        return reply(0, outputs.get(command))
      },
      () => planDeletionOnly('.', 'head', 'verified', 'main'),
    )
  }

  test('검증 커밋 뒤 index 에 적힌 계획 폴더를 통째로 삭제한 커밋은 받는다', () => {
    assert.equal(check(allDeleted), true)
  })

  test('다른 문서를 바꾸거나 다른 계획이나 일부 파일만 지우면 계획 삭제 예외를 거부한다', () => {
    assert.equal(check(`${allDeleted}\nA\tdocs.md`), false)
    assert.equal(check('D\ttasks/plan2-b/index.json\nD\ttasks/plan2-b/phase-01.md'), false)
    assert.equal(check(`D\t${phase}`), false)
  })
})
