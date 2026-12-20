// orch init --apply 가 확인 파일의 변경만 설정과 공통 지시서 검증 줄에 반영하는지 임시 저장소로 본다.
// 스펙: docs/features/orch-onboarding/spec.md 의 REQ5, REQ6, REQ7.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { syncCommon } from '../../spec/sync-common.ts'
import { cleanupRepos, draftWith, initScript, makeRepo, orchInit, readMaybe, TEMPLATE } from '../../../tests/helpers/init-repo.ts'

afterEach(cleanupRepos)

const MARK = 'touch "$PWD/ran-marker"'
const config = (dir: string) => readMaybe(join(dir, '.orch', 'config.json'))
const spec = (dir: string) => readMaybe(join(dir, '.orch', 'specs', 'spec-common.md'))
const OLD_SPEC = '## 공통\n\n- 저장소만의 규칙\n- 검증 명령(`npm test`)을 실제로 실행한다. <!-- orch-rule: verify -->\n- 다른 줄\n'

test('공통 지시서가 없으면 틀을 채워 만들고 확인받지 않은 포맷 명령 줄은 뺀다', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ scripts: { test: MARK } }), 'CLAUDE.md': '' })
  const file = await draftWith(repo, '["unit"]', (d) => {
    d.required.base_branch.choice = 'proposed'
    d.required.required_checks.choice = 'proposed'
    d.required.verify_command.choice = 'proposed'
  })
  const done = await orchInit(repo, ['--apply', file], '["unit"]')
  assert.equal(done.status, 0, done.stdout + done.stderr)
  const text = spec(repo.dir)!
  assert.ok(text.includes('- 검증 명령(`npm test`)을 실제로 실행한다. <!-- orch-rule: verify -->'))
  assert.ok(text.includes(`대상 저장소는 ${repo.dir} 다.`))
  assert.ok(text.includes('시작점은 `origin/main` 최신이다'))
  assert.ok(text.includes('`README.md`, `CLAUDE.md` 를 읽는다'))
  assert.ok(text.includes('서버 원격 접속은 하지 않는다'), '원격 접속 권한을 주는 문장을 만들지 않는다')
  assert.doesNotMatch(text, /\{\{[A-Z_]+\}\}/, '자리표시자가 남지 않는다')
  assert.ok(!text.includes('코드를 고친 뒤'), '확인받지 않은 포맷 명령 줄은 뺀다')
  assert.equal(config(repo.dir), null, '기본값과 같은 선택은 설정에 쓰지 않는다')
  assert.equal(existsSync(join(repo.dir, 'ran-marker')), false, '적용도 후보 명령을 실행하지 않는다')
  assert.ok(existsSync(join(repo.dir, '.orch', 'config.reference.jsonc')), '참고 파일을 만든다')
})

test('기존 지시서에서는 검증 줄의 명령만 바꾸고 sync-common 왕복에서도 그대로다', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ scripts: { test: 'x', build: 'y' } }) }, { orch: { spec: OLD_SPEC } })
  const exclude = readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8')
  const file = await draftWith(repo, '[]', (d) => {
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'npm run build && npm test'
  })
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.equal(spec(repo.dir), OLD_SPEC.replace('`npm test`', '`npm run build && npm test`'))
  assert.match(done.stdout, /INIT-SKIPPED 기준 브랜치: 고르지 않아 적용하지 않았다/)
  assert.equal(readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8'), exclude, '이미 제외한 .orch/ 는 그대로 둔다')
  const template = readFileSync(TEMPLATE, 'utf8')
  assert.ok(!syncCommon(spec(repo.dir)!, template, repo.dir).output.some((line) => /^SYNC-\w+ verify\b/.test(line)), '동기화는 확인한 명령을 덮지 않는다')
})

test('표지 없는 옛 검증 줄이 하나면 명령을 바꾸며 표지를 붙이고, 여럿이면 지시서를 그대로 둔다', async () => {
  const legacy = '- 끝까지 진행한다. 검증 명령(`make`)을 실제로 실행한다.\n'
  const repo = makeRepo({}, { orch: { spec: legacy } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'make test'
  })
  assert.equal((await initScript(repo, ['--apply', file])).status, 0)
  assert.equal(spec(repo.dir), '- 끝까지 진행한다. 검증 명령(`make test`)을 실제로 실행한다. <!-- orch-rule: verify keep -->\n')

  const two = '- 검증 명령(`a`)을 실제로 실행한다.\n- 검증 명령(`b`)을 실제로 실행한다.\n'
  const other = makeRepo({}, { orch: { spec: two } })
  const otherFile = await draftWith(other, '[]', (d) => {
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'c'
  })
  const done = await initScript(other, ['--apply', otherFile])
  assert.equal(done.status, 1)
  assert.match(done.stdout, /INIT-MANUAL spec .*후보가 2개다\(1, 2줄\)/)
  assert.equal(spec(other.dir), two)
})

test('정리 후보는 고른 것만 지우고 다른 값과 지시서는 보존한다', async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { method: 'merge', poll_min_sec: 60 }, finish: { deploy_workflow: 'cd.yml', deploy_branch: 'main' } }, spec: OLD_SPEC } })
  const file = await draftWith(repo, '[]', (d) => {
    d.changes = [{ op: 'unset', path: 'queue.method' }]
  })
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { poll_min_sec: 60 }, finish: { deploy_workflow: 'cd.yml', deploy_branch: 'main' } })
  assert.equal(spec(repo.dir), OLD_SPEC)
})

test('CI 없음을 확인받으면 allow_no_checks 를 켜고, 다른 브랜치를 고르면 설정에 쓰고 origin/HEAD 를 맞추라고 알린다', async () => {
  const repo = makeRepo({}, { orch: { config: {} } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.required_checks.choice = 'none'
    d.required.base_branch.choice = 'input'
    d.required.base_branch.value = 'develop'
  })
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { allow_no_checks: true }, finish: { base_branch: 'develop' } })
  assert.match(done.stdout, /INIT-NOTE .*git remote set-head origin develop/)
})

test('확인 파일을 만든 뒤 설정이 바뀌면 아무것도 쓰지 않고 새 제안을 낸다', async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { method: 'merge' } }, spec: OLD_SPEC } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'make'
    d.changes = [{ op: 'unset', path: 'queue.method' }]
  })
  writeFileSync(join(repo.dir, '.orch', 'config.json'), '{"queue":{"method":"squash"}}\n')
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 1)
  assert.match(done.stdout, /^INIT-STALE /m)
  assert.match(done.stdout, /^INIT-PROPOSAL /m)
  assert.equal(config(repo.dir), '{"queue":{"method":"squash"}}\n')
  assert.equal(spec(repo.dir), OLD_SPEC)
})

test('설정에 오류가 있으면 오류 수정과 다른 파일의 변경만 적용하고 오류 키를 둔 채 다른 키를 바꾸지 않는다', async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { typo_key: 1 } }, spec: OLD_SPEC } })
  const other = await draftWith(repo, '[]', (d) => {
    d.changes = [{ op: 'set', path: 'queue.method', value: 'squash' }]
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'make'
  })
  const rejected = await initScript(repo, ['--apply', other])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stdout, /INIT-REJECTED config .*오류를 고치는 변경만 받는다.*queue\.method/)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { typo_key: 1 } })
  assert.ok(spec(repo.dir)!.includes('검증 명령(`make`)'), '오류 없는 지시서 변경은 적용한다')

  const fix = await draftWith(repo, '[]', (d) => {
    d.changes = [{ op: 'unset', path: 'queue.typo_key' }]
  })
  assert.equal((await initScript(repo, ['--apply', fix])).status, 0)
  assert.deepEqual(JSON.parse(config(repo.dir)!), {})
})

test('지운 키를 지우는 변경은 핸들러 이행을 안내하며 거절하고 잘못된 값의 설정도 거절한다', async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { before: 'backup.sh' } } } })
  const removed = await draftWith(repo, '[]', (d) => {
    d.changes = [{ op: 'unset', path: 'queue.before' }]
  })
  const done = await initScript(repo, ['--apply', removed])
  assert.equal(done.status, 1)
  assert.match(done.stdout, /migrate-hooks/)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { before: 'backup.sh' } })

  const clean = makeRepo({}, { orch: { config: {} } })
  const bad = await draftWith(clean, '[]', (d) => {
    d.changes = [{ op: 'set', path: 'queue.poll_min_sec', value: -1 }]
  })
  const badDone = await initScript(clean, ['--apply', bad])
  assert.equal(badDone.status, 1)
  assert.match(badDone.stdout, /INIT-REJECTED config .*queue\.poll_min_sec/)
})

test('선택이 필요한 항목에 proposed 를 주거나 형식이 틀린 확인 파일은 아무것도 쓰지 않는다', async () => {
  const repo = makeRepo({ 'a/package.json': JSON.stringify({ scripts: { test: 'x' } }), 'b/package.json': JSON.stringify({ scripts: { test: 'y' } }) }, { orch: { spec: OLD_SPEC } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.verify_command.choice = 'proposed'
  })
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 2)
  assert.match(done.stdout, /INIT-INVALID required\.verify_command: 상태가 choose 라 proposed 를 받지 않는다/)
  assert.equal(spec(repo.dir), OLD_SPEC)
})

test('지운 옛 키가 남아 있어도 관계없는 설정 변경은 적용한다', async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { before: 'backup.sh' } } } })
  const file = await draftWith(repo, '[]', (d) => {
    d.changes = [{ op: 'set', path: 'queue.method', value: 'squash' }]
  })
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { before: 'backup.sh', method: 'squash' } })
})

test('기준 브랜치를 유지하면 새 공통 지시서에 설정의 브랜치를 쓴다', async () => {
  const repo = makeRepo({}, { orch: { config: { finish: { base_branch: 'develop' } } } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.base_branch.choice = 'keep'
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'make test'
  })
  assert.equal((await initScript(repo, ['--apply', file])).status, 0)
  const text = spec(repo.dir)!
  assert.ok(text.includes('시작점은 `origin/develop` 최신이다'))
  assert.ok(text.includes('base 는 develop 다'))
})

test('CRLF 와 유니코드 줄 구분자가 든 지시서에서도 verify 줄만 바꾸고 줄바꿈을 지킨다', async () => {
  const text = '- 앞 줄 이어짐\r\n- 검증 명령(`old`)을 실제로 실행한다. <!-- orch-rule: verify -->\r\n- 검증 명령(`other`)을 돈다\r\n'
  const repo = makeRepo({}, { orch: { spec: text } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'new'
  })
  assert.equal((await initScript(repo, ['--apply', file])).status, 0)
  assert.equal(spec(repo.dir), text.replace('`old`', '`new`'))
})

test('백틱이 든 명령, 잘못된 브랜치 이름, 겹치는 변경 경로는 확인 파일 오류다', async () => {
  const repo = makeRepo({}, { orch: { config: {} } })
  const file = await draftWith(repo, '[]', (d) => {
    d.required.verify_command.choice = 'input'
    d.required.verify_command.value = 'echo `x`'
    d.required.base_branch.choice = 'input'
    d.required.base_branch.value = '-x'
    d.changes = [
      { op: 'set', path: 'queue.auto_review.review_checks', value: ['r'] },
      { op: 'set', path: 'queue.auto_review', value: {} },
    ]
  })
  const done = await initScript(repo, ['--apply', file])
  assert.equal(done.status, 2)
  assert.match(done.stdout, /verify_command\.value 는 백틱 없는/)
  assert.match(done.stdout, /base_branch\.value 는 브랜치 이름/)
  assert.match(done.stdout, /겹치는 경로/)
  assert.equal(config(repo.dir), '{}\n')
})
