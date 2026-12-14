// 두 맥 경계의 orca 래퍼(scripts/lib/multi-mac/orca), 설치 hook(hooks/multi-mac-env.ts), 설치 점검(scripts/lib/multi-mac/multi-mac-check.ts)을 본다.
// 진짜 orca 자리에는 받은 인자를 파일에 적는 가짜 orca CLI 를 둔다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeFixture, type Fixture } from '../../../tests/fixtures/multi-mac.ts'

const GUARD = import.meta.dirname
const ENV_HOOK = fileURLToPath(new URL('../../../hooks/multi-mac-env.ts', import.meta.url))
const CHECK = fileURLToPath(new URL('./multi-mac-check.ts', import.meta.url))
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url))

describe('orca 래퍼', () => {
  let fx: Fixture
  let log: string
  let pathValue: string
  before(() => {
    fx = makeFixture()
    const bin = join(fx.root, 'bin')
    mkdirSync(bin)
    log = join(fx.root, 'orca.log')
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 7\n`)
    chmodSync(join(bin, 'orca'), 0o755)
    pathValue = `${GUARD}:${bin}:${process.env.PATH}`
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  function orca(args: string[], extra: NodeJS.ProcessEnv = {}) {
    rmSync(log, { force: true })
    const env = { ...fx.env, PATH: pathValue, CLAUDECODE: '1', ...extra }
    for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k]
    const done = spawnSync('orca', args, { cwd: fx.repo, env, encoding: 'utf8' })
    return { code: done.status, stderr: done.stderr, called: existsSync(log) ? readFileSync(log, 'utf8').trim() : null }
  }

  test('로컬 호출과 허용한 send 는 진짜 orca 로 넘기고 종료 코드를 돌려준다', () => {
    assert.deepEqual(orca(['terminal', 'list', '--json']), { code: 7, stderr: '', called: 'terminal list --json' })
    const sent = orca(['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body', 'hello'])
    assert.equal(sent.code, 7)
    assert.equal(sent.called, 'orchestration send --on peer-mac --to term_peer --body hello')
  })

  test('상대 맥 조회와 판별하지 못한 에이전트의 호출은 진짜 orca 를 부르지 않고 126 으로 끝낸다', () => {
    for (const [args, extra] of [
      [['terminal', 'list', '--environment', 'peer-mac'], {}],
      [['search', 'x', '--on', 'peer-mac'], {}],
      [['terminal', 'list'], { ORCA_ENVIRONMENT: 'peer-mac' }],
      [['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body', 'b'], { CLAUDECODE: undefined }],
      [['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body-file', '/etc/hosts'], {}],
    ] as Array<[string[], NodeJS.ProcessEnv]>) {
      const r = orca(args, extra)
      assert.equal(r.code, 126, args.join(' '))
      assert.equal(r.called, null, args.join(' '))
      assert.match(r.stderr, /orch 두 맥 경계/)
    }
  })

  test('하위 스크립트가 부른 orca 도 같은 판정을 거친다', () => {
    rmSync(log, { force: true })
    const done = spawnSync('sh', ['-c', 'orca terminal list --on peer-mac; echo "exit=$?"'], {
      cwd: fx.repo,
      env: { ...fx.env, PATH: pathValue, CLAUDECODE: '1' },
      encoding: 'utf8',
    })
    assert.match(done.stdout, /exit=126/)
    assert.equal(existsSync(log), false)
  })

  test('원격 지정 없는 reply 는 다른 맥 메일이면 막고 같은 맥 worker 메일이면 진짜 orca 로 넘긴다', () => {
    const bin = join(fx.root, 'reply-bin')
    mkdirSync(bin, { recursive: true })
    const replies = join(fx.root, 'reply.log')
    const inbox = JSON.stringify({
      ok: true,
      result: {
        messages: [
          { id: 'msg_local', from: 'term_worker' },
          { id: 'msg_remote', from: 'term_far on peer-device' },
        ],
      },
    })
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\nif [ "$1 $2" = "orchestration inbox" ]; then printf '%s' '${inbox}'; exit 0; fi\nprintf '%s\\n' "$*" >> '${replies}'\nexit 0\n`)
    chmodSync(join(bin, 'orca'), 0o755)
    const env = { ...fx.env, PATH: `${GUARD}:${bin}:${process.env.PATH}`, CLAUDECODE: '1' }
    const run = (id: string) => {
      rmSync(replies, { force: true })
      const done = spawnSync('orca', ['orchestration', 'reply', '--id', id, '--body', 'b'], { cwd: fx.repo, env, encoding: 'utf8' })
      return { code: done.status, stderr: done.stderr, called: existsSync(replies) ? readFileSync(replies, 'utf8').trim() : null }
    }
    assert.deepEqual(run('msg_local'), { code: 0, stderr: '', called: 'orchestration reply --id msg_local --body b' })
    const remote = run('msg_remote')
    assert.equal(remote.code, 126)
    assert.equal(remote.called, null)
    assert.match(remote.stderr, /orca orchestration send --on peer-mac --to term_peer/)
  })

  test('설치 점검은 래퍼가 맨 앞이고 정책과 저장소 설정이 맞으면 모두 OK 다', () => {
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, '--repo', fx.repo], {
      env: { ...fx.env, PATH: pathValue, CLAUDECODE: '1' },
      encoding: 'utf8',
    })
    // 테스트는 ORCH_MULTI_MAC_POLICY 로 합성 정책을 읽으므로 정책 경로 줄만 FAIL 이다
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.deepEqual(
      done.stdout
        .split('\n')
        .filter((l) => l.startsWith('FAIL'))
        .map((l) => l.split(':')[0]),
      ['FAIL 정책 경로'],
    )
    assert.match(done.stdout, /^OK 허용 판정/m)
    assert.match(done.stdout, /^OK 차단 판정/m)
  })

  test('설치 점검은 저장소 설정이 옛 이름 multi-mac.json 뿐이면 그 파일을 읽고 새 이름으로 옮기라고 FAIL 로 알린다', () => {
    const fresh = join(fx.repo, '.orch', 'peer-boundary.json')
    const old = join(fx.repo, '.orch', 'multi-mac.json')
    renameSync(fresh, old)
    try {
      const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, '--repo', fx.repo], {
        env: { ...fx.env, PATH: pathValue, CLAUDECODE: '1' },
        encoding: 'utf8',
      })
      assert.equal(done.status, 1, done.stdout + done.stderr)
      assert.match(done.stdout, /^FAIL 저장소 설정 이름: 옛 이름 .*multi-mac\.json 을 읽었다\. peer-boundary\.json 로 이름을 옮긴다/m)
      assert.match(done.stdout, /^OK 저장소 설정/m, '옛 이름이라도 내용은 읽어 판정을 이어 간다')
      assert.match(done.stdout, /^OK 허용 판정/m)
    } finally {
      renameSync(old, fresh)
    }
  })

  test('설치 점검은 저장소 설정의 새 이름과 옛 이름이 함께 있으면 새 이름만 읽고 옛 파일을 지우라고 FAIL 로 알린다', () => {
    const old = join(fx.repo, '.orch', 'multi-mac.json')
    // 옛 파일은 깨진 내용으로 두어, 새 이름만 읽는다는 것을 판정 결과로 확인한다
    writeFileSync(old, '{broken')
    try {
      const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, '--repo', fx.repo], {
        env: { ...fx.env, PATH: pathValue, CLAUDECODE: '1' },
        encoding: 'utf8',
      })
      assert.equal(done.status, 1, done.stdout + done.stderr)
      assert.match(done.stdout, /^FAIL 저장소 설정 이름: 새 이름과 옛 이름이 함께 있어 새 이름만 읽는다\. 옛 파일 .*multi-mac\.json 를 지운다/m)
      assert.match(done.stdout, /^OK 저장소 설정/m)
    } finally {
      rmSync(old, { force: true })
    }
  })

  test('저장소 설정의 새 이름이 깨졌으면 정상인 옛 이름으로 넘어가지 않고 저장소 설정을 FAIL 로 막는다', () => {
    const fresh = join(fx.repo, '.orch', 'peer-boundary.json')
    const old = join(fx.repo, '.orch', 'multi-mac.json')
    const saved = readFileSync(fresh, 'utf8')
    writeFileSync(old, saved)
    writeFileSync(fresh, '{broken')
    try {
      const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, '--repo', fx.repo], {
        env: { ...fx.env, PATH: pathValue, CLAUDECODE: '1' },
        encoding: 'utf8',
      })
      assert.match(done.stdout, /^FAIL 저장소 설정: .*peer-boundary\.json/m, done.stdout)
      assert.doesNotMatch(done.stdout, /^OK 저장소 설정/m)
      assert.doesNotMatch(done.stdout, /^OK 허용 판정/m)
    } finally {
      writeFileSync(fresh, saved)
      rmSync(old, { force: true })
    }
  })

  test('설치 점검은 래퍼가 PATH 에 없으면 FAIL 이다', () => {
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, '--repo', fx.repo], {
      env: { ...fx.env, PATH: `${join(fx.root, 'bin')}:${process.env.PATH}`, CLAUDECODE: '1' },
      encoding: 'utf8',
    })
    assert.equal(done.status, 1)
    assert.match(done.stdout, /^FAIL PATH 의 orca/m)
  })

  test('세션 저장소가 허용 목록 밖이면 하위 스크립트가 허용 저장소로 옮겨 가 보내도 막는다', () => {
    const r = orca(['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body', 'b'], { ORCH_SESSION_CWD: fx.outside })
    assert.equal(r.code, 126)
    assert.equal(r.called, null)
    assert.match(r.stderr, /acme-corp\/internal/)
  })

  test('PATH 에 다른 버전의 래퍼가 함께 있어도 서로를 부르지 않고 진짜 orca 로 간다', () => {
    const other = otherBundle('0.1.0')
    rmSync(log, { force: true })
    const done = spawnSync('orca', ['terminal', 'list'], {
      cwd: fx.repo,
      env: { ...fx.env, PATH: `${other}:${pathValue}`, CLAUDECODE: '1' },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(done.status, 7, done.stderr)
    assert.equal(readFileSync(log, 'utf8').trim(), 'terminal list')
  })

  // 다른 버전의 플러그인 설치본을 흉내 낸다. 래퍼가 import 하는 폴더와 버전을 적은 plugin.json 을 복사한다
  function otherBundle(version: string): string {
    const other = join(fx.root, 'cache', 'fos-skills', version)
    for (const dir of ['skills/orch/scripts', 'skills/orch/hooks', 'modules']) cpSync(join(ROOT, dir), join(other, dir), { recursive: true })
    mkdirSync(join(other, '.claude-plugin'), { recursive: true })
    writeFileSync(join(other, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fos-skills', version }))
    return join(other, 'skills/orch/scripts/lib/multi-mac')
  }

  test('설치 점검은 맨 앞 래퍼가 지금 설치본과 다른 버전이면 PATH 의 orca 를 FAIL 로 알린다', () => {
    const old = otherBundle('0.0.1')
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, '--repo', fx.repo], {
      env: { ...fx.env, PATH: `${old}:${pathValue}`, CLAUDECODE: '1' },
      encoding: 'utf8',
    })
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^FAIL PATH 의 orca: 맨 앞 래퍼의 버전 0\.0\.1 가 지금 설치본 .* 와 다르다/m)
  })

  test('세션 시작 hook 이 적은 줄은 PATH 에 남은 다른 버전의 래퍼 폴더를 모두 빼고 지금 버전 하나만 맨 앞에 둔다', () => {
    const envFile = join(fx.root, 'claude-env-stale')
    rmSync(envFile, { force: true })
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENV_HOOK], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: fx.repo }),
      env: { ...fx.env, CLAUDE_ENV_FILE: envFile },
      encoding: 'utf8',
    })
    assert.equal(done.status, 0, done.stderr)
    const stale = '/cache/0.206.0/skills/orch/scripts/lib/multi-mac:/cache/0.197.1/skills/orch/scripts/lib/multi-mac/'
    for (const shell of ['sh', 'bash']) {
      const sourced = spawnSync(shell, ['-c', `. '${envFile}'; printf '%s' "$PATH"`], { env: { PATH: `${stale}:/usr/bin:/a b:/bin` }, encoding: 'utf8' })
      assert.equal(sourced.stdout, `${GUARD}:/usr/bin:/a b:/bin`, shell)
    }
  })

  test('세션 시작 hook 은 래퍼 폴더를 PATH 앞에, 세션 디렉터리를 ORCH_SESSION_CWD 로 적는다', () => {
    const envFile = join(fx.root, 'claude-env')
    rmSync(envFile, { force: true })
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENV_HOOK], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: fx.repo }),
      env: { ...fx.env, ORCH_MULTI_MAC_POLICY: join(fx.root, 'none.json'), CLAUDE_ENV_FILE: envFile },
      encoding: 'utf8',
    })
    assert.equal(done.status, 0, done.stderr)
    const sourced = spawnSync('sh', ['-c', `. '${envFile}'; . '${envFile}'; printf '%s|%s' "$PATH" "$ORCH_SESSION_CWD"`], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.equal(sourced.stdout, `${GUARD}:/usr/bin:/bin|${fx.repo}`)
  })
})
