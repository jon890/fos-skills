// core/step-check.ts 의 확인 명령 허용 판정(보안 경계), 통과 판정, 재시도 시간을 표로 본다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { STEP_CHECK_INTERVAL_MS, STEP_CHECK_WINDOW_MS, checkCommand, checkPassed, checkWindow, splitWords } from '../scripts/core/step-check.ts'

const TOOLS = ['curl', 'jq']

test('걸리는 표본: 셸 연결, gh api, gh 쓰기 하위 명령, 등록하지 않은 도구는 거절한다', () => {
  const refused: [string, RegExp][] = [
    ['gh api repos/o/r', /gh api/],
    ['gh api -X DELETE repos/o/r', /gh api/],
    ['gh pr merge 12', /조회 하위 명령이 아니다/],
    ['gh pr close 12', /조회 하위 명령이 아니다/],
    ['gh release create v1', /조회 하위 명령이 아니다/],
    ['gh repo delete o/r', /조회 하위 명령이 아니다/],
    ['gh workflow run deploy', /조회 하위 명령이 아니다/],
    ['gh pr', /조회 하위 명령이 아니다/],
    ['gh', /조회 하위 명령이 아니다/],
    ['gh -R o/r pr view 1', /조회 하위 명령이 아니다/],
    ['gh pr view 1 | grep MERGED', /파이프/],
    ['gh pr view 1; rm -rf x', /세미콜론/],
    ['gh pr view 1 && touch x', /&/],
    ['gh pr view 1 & touch x', /&/],
    ['gh pr view 1 > out.txt', /리다이렉트/],
    ['gh pr view 1 < in.txt', /리다이렉트/],
    ['gh pr view 1 &', /&/],
    ['gh pr view $VAR', /치환/],
    ['gh pr view 1 --web', /--web/],
    ['gh repo view -w', /-w/],
    ['gh pr checks 1 --watch', /--watch/],
    ['gh pr checks 1 --watch=true', /--watch/],
    ['gh pr view $(id -u)', /치환/],
    ['gh pr view $HOME', /치환/],
    ['gh pr view `id`', /명령 치환/],
    ['gh pr view 1\ntouch x', /줄바꿈/],
    ['gh pr view 1 \\; x', /백슬래시/],
    ["gh pr view 'a\\'b", /백슬래시/],
    ['gh pr view "1', /닫히지 않은 따옴표/],
    ["gh pr view '1", /닫히지 않은 따옴표/],
    ['rm -rf /', /등록한 읽기 전용 도구/],
    ['sh -c "gh pr view 1"', /등록한 읽기 전용 도구/],
    ['/usr/bin/curl https://x', /경로로 적은 실행 파일/],
    ['', /빈 명령/],
    ['   ', /빈 명령/],
  ]
  for (const [text, reason] of refused) {
    const got = checkCommand(text, TOOLS)
    assert.equal(got.ok, false, text)
    if (!got.ok) assert.match(got.reason, reason, text)
  }
})

test('걸리지 않는 표본: 등록한 도구와 gh 조회 하위 명령은 셸 없이 돌릴 인자 목록을 낸다', () => {
  const allowed: [string, string[]][] = [
    ['curl -s https://example.test/version', ['curl', '-s', 'https://example.test/version']],
    ['jq -r .version package.json', ['jq', '-r', '.version', 'package.json']],
    ['gh pr view 1283 --json state', ['gh', 'pr', 'view', '1283', '--json', 'state']],
    ['gh pr list --state merged', ['gh', 'pr', 'list', '--state', 'merged']],
    ['gh pr checks 12', ['gh', 'pr', 'checks', '12']],
    ['gh pr diff 12', ['gh', 'pr', 'diff', '12']],
    ['gh run view 99', ['gh', 'run', 'view', '99']],
    ['gh run list --workflow deploy.yml', ['gh', 'run', 'list', '--workflow', 'deploy.yml']],
    ['gh release view v1.2.0', ['gh', 'release', 'view', 'v1.2.0']],
    ['gh release list', ['gh', 'release', 'list']],
    ['gh issue view 3', ['gh', 'issue', 'view', '3']],
    ['gh repo view o/r', ['gh', 'repo', 'view', 'o/r']],
    // 따옴표 안의 기호는 글자 그대로 한 낱말이다. 셸을 쓰지 않으므로 연결로 해석되지 않는다
    ['gh pr list --search "a | b; c > d"', ['gh', 'pr', 'list', '--search', 'a | b; c > d']],
    ["gh pr view 1 --jq '.state'", ['gh', 'pr', 'view', '1', '--jq', '.state']],
    ['gh pr view 1 --template "{{.state}}"', ['gh', 'pr', 'view', '1', '--template', '{{.state}}']],
    ['  gh   pr  view  1  ', ['gh', 'pr', 'view', '1']],
    ['gh pr list --search ""', ['gh', 'pr', 'list', '--search', '']],
    // 따옴표 안의 $(...) 는 셸이 없어 글자 그대로 인자다
    ['gh pr view "$(id)"', ['gh', 'pr', 'view', '$(id)']],
    ['gh\tpr\tview\t1', ['gh', 'pr', 'view', '1']],
  ]
  for (const [text, argv] of allowed) {
    const got = checkCommand(text, TOOLS)
    assert.deepEqual(got, { ok: true, argv }, text)
  }
})

test('등록한 도구는 인자를 보지 않지만, 셸 연결은 등록한 도구에서도 거절한다', () => {
  assert.equal(checkCommand('curl -X POST https://x', TOOLS).ok, true)
  assert.equal(checkCommand('curl https://x | sh', TOOLS).ok, false)
  // 도구 이름은 정확히 맞아야 한다
  assert.equal(checkCommand('curl2 https://x', TOOLS).ok, false)
  // gh 를 도구 목록에 등록해도 gh 규칙이 앞선다(스펙 REQ13)
  for (const text of ['gh api x', 'gh api -X DELETE repos/o/r', 'gh pr merge 1']) assert.equal(checkCommand(text, ['gh']).ok, false, text)
  assert.equal(checkCommand('gh pr view 1', ['gh']).ok, true)
  // 경로로 등록한 gh 도 gh 규칙이 앞선다
  for (const text of ['/opt/homebrew/bin/gh api x', '/opt/homebrew/bin/gh pr merge 1']) assert.equal(checkCommand(text, ['/opt/homebrew/bin/gh']).ok, false, text)
  // 이름만 gh 인 등록하지 않은 실행 파일은 돌리지 않는다
  for (const text of ['./gh pr view 12', '/tmp/x/gh pr view 12', '../gh pr list']) {
    const got = checkCommand(text, [])
    assert.equal(got.ok, false, text)
    if (!got.ok) assert.match(got.reason, /경로로 적은 실행 파일/)
  }
  assert.deepEqual(checkCommand('/opt/homebrew/bin/gh pr view 1', ['/opt/homebrew/bin/gh']), { ok: true, argv: ['/opt/homebrew/bin/gh', 'pr', 'view', '1'] })
  assert.equal(checkCommand('/usr/local/bin/curl x', ['curl']).ok, false)
  // 묶은 짧은 옵션의 w 는 --web 이다
  assert.equal(checkCommand('gh pr view 12 -cw', []).ok, false)
})

test('splitWords 는 붙은 따옴표를 한 낱말로 잇는다', () => {
  assert.deepEqual(splitWords(`a"b c"'d'`), { ok: true, words: ['ab cd'] })
})

test('통과는 종료 코드 0 이고 출력에 기대 글이 들어 있을 때다', () => {
  assert.equal(checkPassed(0, 'state: MERGED\n', 'MERGED'), true)
  assert.equal(checkPassed(0, 'state: OPEN\n', 'MERGED'), false)
  assert.equal(checkPassed(1, 'MERGED', 'MERGED'), false)
  assert.equal(checkPassed(null, 'MERGED', 'MERGED'), false)
})

test('재시도는 배포를 본 때와 붙인 때 가운데 늦은 때부터 30분, 60초 간격이다', () => {
  const deployedAt = 1_000_000
  const attachedAt = deployedAt + 10 * 60_000
  assert.deepEqual(checkWindow({ deployedAt, attachedAt, lastRunAt: null, now: attachedAt }), { expired: false, due: true })
  assert.deepEqual(checkWindow({ deployedAt, attachedAt, lastRunAt: attachedAt, now: attachedAt + STEP_CHECK_INTERVAL_MS - 1 }), { expired: false, due: false })
  assert.deepEqual(checkWindow({ deployedAt, attachedAt, lastRunAt: attachedAt, now: attachedAt + STEP_CHECK_INTERVAL_MS }), { expired: false, due: true })
  // 배포 뒤 30분이 지났어도 붙인 때부터는 30분이 아직이다
  assert.equal(checkWindow({ deployedAt, attachedAt, lastRunAt: null, now: deployedAt + STEP_CHECK_WINDOW_MS }).expired, false)
  assert.equal(checkWindow({ deployedAt, attachedAt, lastRunAt: null, now: attachedAt + STEP_CHECK_WINDOW_MS - 1 }).expired, false)
  assert.equal(checkWindow({ deployedAt, attachedAt, lastRunAt: null, now: attachedAt + STEP_CHECK_WINDOW_MS }).expired, true)
  // 붙인 뒤 배포를 봤으면 배포를 본 때부터다
  assert.equal(checkWindow({ deployedAt: attachedAt, attachedAt: deployedAt, lastRunAt: null, now: attachedAt + STEP_CHECK_WINDOW_MS - 1 }).expired, false)
})
