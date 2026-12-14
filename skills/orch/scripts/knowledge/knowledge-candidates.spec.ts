// orch knowledge add, list, set 명령(knowledge/knowledge-candidates.ts)이 후보 하나를 파일 하나로 적고, 같은 후보를 합치고,
// 비밀값과 설정 밖 층을 막고, 상태 전이를 지키는지 본다(스펙 REQ1~REQ5, REQ12). 임시 git 저장소의 .orch 를 쓴다.
// moved, harvest 가 from-workers/knowledge 지식 파일의 옮김을 적고 옮기지 않은 파일을 내는지도 본다(지식 거두기 스펙 REQ6).

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./knowledge-candidates.ts', import.meta.url))

let sandbox: string
let repo: string
let dir: string

function env() {
  const e = { ...process.env }
  delete e.ORCH_DIR
  return e
}

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' })
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-candidates-')))
  repo = join(sandbox, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  dir = join(repo, '.orch', 'knowledge')
})
afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

function run(args: string[], at = repo) {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args, '--repo', at], { encoding: 'utf8', env: env() })
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

function add(layer: string, topic: string, fact: string, ...more: string[]) {
  return run(['add', '--layer', layer, '--topic', topic, '--fact', fact, ...more])
}

function files(): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .sort()
  } catch {
    return []
  }
}

function read(name: string): string {
  return readFileSync(join(dir, name), 'utf8')
}

function idOf(stdout: string): string {
  const m = /^KNOWLEDGE-(?:ADDED|MERGED) (\S+) /m.exec(stdout)
  assert.ok(m, stdout)
  return m[1]
}

describe('적기', () => {
  test('후보 하나를 적으면 지식 후보 자리에 파일 하나가 생기고 출처가 있으면 후보다', () => {
    const r = add('team', '배포 서버 DNS 변경', '운영 담당에게 요청해야 바뀐다', '--source', '변경 요청 메일 2026-12-01')
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^KNOWLEDGE-ADDED \d{4}-\d{2}-\d{2}-[0-9a-f]{8} 후보\n$/)
    assert.deepEqual(files(), [`${idOf(r.stdout)}.md`])
    const text = read(files()[0])
    assert.match(text, /^종류: 새 사실$/m)
    assert.match(text, /^층: team$/m)
    assert.match(text, /^상태: 후보$/m)
    assert.match(text, /^- \d{4}-\d{2}-\d{2} 운영 담당에게 요청해야 바뀐다 \| 출처: 변경 요청 메일 2026-12-01 \| 적은 곳: 코디네이터$/m)
  })

  test('출처가 비면 보류로 저장한다', () => {
    const r = add('team', '주제', '사실')
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /KNOWLEDGE-ADDED \S+ 보류/)
    assert.match(read(files()[0]), /출처: 없음/)
  })

  test('층, 주제, 사실 가운데 하나가 비면 저장하지 않고 그 칸을 알린다', () => {
    for (const [args, name] of [
      [['--topic', 't', '--fact', 'f'], '층'],
      [['--layer', 'team', '--topic', ' ', '--fact', 'f'], '주제'],
      [['--layer', 'team', '--topic', 't', '--fact', ''], '사실'],
    ] as const) {
      const r = run(['add', ...args])
      assert.equal(r.code, 2, r.stderr)
      assert.match(r.stdout, new RegExp(`^KNOWLEDGE-MISSING ${name}$`, 'm'))
    }
    assert.deepEqual(files(), [])
  })

  test('줄바꿈이나 사실 줄 구분자가 든 입력은 사용법 오류다', () => {
    assert.equal(add('team', '주제', '첫 줄\n둘째 줄').code, 2)
    assert.equal(add('team', '주제', '사실', '--source', 'a | b').code, 2)
    assert.deepEqual(files(), [])
  })

  test('비밀값이나 이메일이 든 칸은 저장하지 않고 칸과 꼴만 알린다', () => {
    const token = `ghp_${'Z'.repeat(36)}`
    const r = add('team', '주제', `배포 토큰은 ${token} 이다`)
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^KNOWLEDGE-SECRET 사실 github-token$/m)
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(token))
    const mail = add('team', '주제', '사실', '--source', 'ops@example.com 의 답')
    assert.equal(mail.code, 1)
    assert.match(mail.stdout, /^KNOWLEDGE-SECRET 출처 email$/m)
    assert.doesNotMatch(mail.stdout + mail.stderr, /ops@example\.com/)
    assert.deepEqual(files(), [])
  })
})

describe('층 설정', () => {
  test('설정에 대상 층이 있으면 그 가운데 하나만 저장한다', () => {
    mkdirSync(join(repo, '.orch'), { recursive: true })
    writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ knowledge: { layers: ['org', 'team'] } }))
    const bad = add('personal', '주제', '사실', '--source', 's')
    assert.equal(bad.code, 1)
    assert.match(bad.stdout, /^KNOWLEDGE-LAYER personal org,team$/m)
    assert.deepEqual(files(), [])
    assert.equal(add('team', '주제', '사실', '--source', 's').code, 0)
  })

  test('설정이 없는 저장소에서는 층 값을 보지 않고 세 명령이 오류 없이 돈다', () => {
    const r = add('아무 층', '주제', '사실', '--source', 's')
    assert.equal(r.code, 0, r.stderr)
    const id = idOf(r.stdout)
    const list = run(['list'])
    assert.equal(list.code, 0, list.stderr)
    assert.equal(list.stdout, `${id}\t새 사실\t아무 층\t후보\t주제\n`)
    const set = run(['set', '--id', id, '--status', '뺌', '--note', '사용자가 뺐다'])
    assert.equal(set.code, 0, set.stderr)
    assert.equal(set.stdout, `KNOWLEDGE-SET ${id} 뺌: 사용자가 뺐다\n`)
  })
})

describe('같은 주제 합치기', () => {
  test('빈칸, 대소문자 차이만 다른 같은 층의 주제는 새 파일 없이 사실 줄을 더한다', () => {
    const first = add('team', '배포 서버 DNS', '첫 사실', '--source', 's1')
    const second = add('team', ' 배포  서버 dns', '둘째 사실', '--source', 's2')
    assert.equal(second.code, 0, second.stderr)
    assert.match(second.stdout, new RegExp(`^KNOWLEDGE-MERGED ${idOf(first.stdout)} 후보$`, 'm'))
    assert.equal(files().length, 1)
    assert.match(read(files()[0]), /첫 사실.*\n.*둘째 사실/)
  })

  test('한글 정규화가 다른 같은 주제도 합친다', () => {
    add('team', '배포 절차', '첫', '--source', 's')
    add('team', '배포 절차'.normalize('NFD'), '둘', '--source', 's')
    assert.equal(files().length, 1)
  })

  test('보류 후보에 출처가 있는 사실이 더해지면 후보가 된다', () => {
    const first = add('team', '주제', '출처 없음')
    assert.match(first.stdout, /보류/)
    assert.match(add('team', '주제', '또 출처 없음').stdout, /KNOWLEDGE-MERGED \S+ 보류/)
    assert.match(add('team', '주제', '출처 있음', '--source', '회의록 링크').stdout, /KNOWLEDGE-MERGED \S+ 후보/)
    assert.match(read(files()[0]), /^상태: 후보$/m)
  })

  test('같은 주제의 새 사실과 저장소 문서 사실은 다른 후보로 남는다', () => {
    add('team', '주제', '맥락 저장소로 갈 사실', '--source', 's')
    const doc = add('team', '주제', '이 저장소 문서가 원본인 사실', '--source', 's', '--repo-doc', 'docs/guide.md')
    assert.match(doc.stdout, /KNOWLEDGE-ADDED/)
    assert.equal(files().length, 2)
    const docFile = `${idOf(doc.stdout)}.md`
    assert.match(read(docFile), /^종류: 저장소 문서$/m)
    assert.match(read(docFile), /^원본 문서: docs\/guide\.md$/m)
  })

  test('뺀 후보와 같은 주제는 다시 적지 않고 뺀 이유를 알린다', () => {
    const id = idOf(add('team', '주제', '사실', '--source', 's').stdout)
    run(['set', '--id', id, '--status', '뺌', '--note', '이미 문서에 있다'])
    const again = add('team', '주제', '뒤에 온 사실', '--source', 's')
    assert.equal(again.code, 1)
    assert.equal(again.stdout, `KNOWLEDGE-DROPPED ${id} 이미 문서에 있다\n`)
    assert.doesNotMatch(read(`${id}.md`), /뒤에 온 사실/)
  })

  test('보낸 주제와 넘긴 주제에 새 사실이 오면 새 후보를 만들고 이전 칸에 앞 후보를 적는다', () => {
    const id = idOf(add('team', '주제', '사실', '--source', 's').stdout)
    // 보내기는 다음 PR 의 명령이라 파일을 직접 보냄으로 바꾼다
    writeFileSync(join(dir, `${id}.md`), read(`${id}.md`).replace('상태: 후보', '상태: 보냄: R7 2026-12-12'))
    const next = add('team', '주제', '보낸 뒤 알게 된 사실', '--source', 's')
    assert.equal(next.code, 0, next.stderr)
    const nextId = idOf(next.stdout)
    assert.equal(nextId, `${id}-2`)
    assert.match(read(`${nextId}.md`), new RegExp(`^이전: ${id}$`, 'm'))
    assert.doesNotMatch(read(`${id}.md`), /보낸 뒤/)
    assert.equal(run(['set', '--id', id, '--status', '넘김', '--note', 'https://example.invalid/pr/3']).code, 0)
    const third = add('team', '주제', '넘긴 뒤 사실', '--source', 's')
    assert.match(third.stdout, new RegExp(`KNOWLEDGE-MERGED ${nextId} `))
  })

  test('두 프로세스가 같은 주제를 함께 적어도 파일 하나에 사실 두 줄이 남는다', async () => {
    const launch = (fact: string) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'add', '--layer', 'team', '--topic', '동시', '--fact', fact, '--source', 's', '--repo', repo], {
          env: env(),
          stdio: 'ignore',
        })
        child.on('close', resolve)
      })
    const codes = await Promise.all([launch('하나'), launch('둘')])
    assert.deepEqual(codes, [0, 0])
    assert.equal(files().length, 1)
    const text = read(files()[0])
    assert.match(text, /하나/)
    assert.match(text, /둘/)
  })
})

describe('적는 자리', () => {
  test('워크트리에서 적은 후보와 주 checkout 에서 적은 후보가 같은 폴더에 같은 꼴로 남고 적은 곳만 다르다', () => {
    const tree = join(sandbox, 'wt-feature')
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree)
    const fromWorker = run(['add', '--layer', 'team', '--topic', '워크트리 주제', '--fact', 'worker 가 적었다', '--source', 's'], tree)
    assert.equal(fromWorker.code, 0, fromWorker.stderr)
    const fromMain = add('team', '주 checkout 주제', '코디네이터가 적었다', '--source', 's')
    assert.equal(fromMain.code, 0, fromMain.stderr)
    assert.equal(files().length, 2)
    const worker = read(`${idOf(fromWorker.stdout)}.md`)
    const main = read(`${idOf(fromMain.stdout)}.md`)
    assert.match(worker, /적은 곳: worker wt-feature$/m)
    assert.match(main, /적은 곳: 코디네이터$/m)
    const heads = (text: string) =>
      text
        .split('\n')
        .filter((line) => /^[^-][^:]*:/.test(line))
        .map((line) => line.split(':')[0])
    assert.deepEqual(heads(worker), heads(main))
  })
})

describe('상태 바꾸기', () => {
  test('표에 없는 전이는 하지 않는다', () => {
    const id = idOf(add('team', '주제', '사실', '--source', 's').stdout)
    const r = run(['set', '--id', id, '--status', '넘김', '--note', 'pr'])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /바꿀 수 없다/)
    assert.equal(run(['set', '--id', 'none', '--status', '뺌', '--note', 'x']).code, 1)
    assert.equal(run(['set', '--id', id, '--status', '후보', '--note', 'x']).code, 2)
  })

  test('list --open 은 보류, 후보, 보냄만 낸다', () => {
    const a = idOf(add('team', '가', '사실').stdout)
    const b = idOf(add('team', '나', '사실', '--source', 's').stdout)
    run(['set', '--id', b, '--status', '뺌', '--note', 'x'])
    const r = run(['list', '--open'])
    assert.equal(r.stdout, `${a}\t새 사실\tteam\t보류\t가\n`)
  })
})

describe('고침 후보 적기', () => {
  test('--fix 로 적으면 종류가 기존 쪽 고침이고 고칠 쪽 칸에 쪽 경로가 남는다', () => {
    const done = add('team', '빌드 서버 접속 절차', '접속 담당이 바뀌었다', '--source', '공지 링크', '--fix', 'team/build-access.md')
    assert.equal(done.code, 0, done.stderr)
    const text = read(`${idOf(done.stdout)}.md`)
    assert.match(text, /^종류: 기존 쪽 고침$/m)
    assert.match(text, /^고칠 쪽: team\/build-access\.md$/m)
    assert.match(text, /^상태: 후보$/m)
  })

  test('같은 쪽의 고침은 합치고, 같은 주제라도 고칠 쪽이 다르면 다른 후보로 남는다', () => {
    add('team', '접속 절차', '첫 사실', '--source', 's', '--fix', 'team/a.md')
    assert.match(add('team', '접속 절차', '둘째 사실', '--source', 's', '--fix', 'team/a.md').stdout, /KNOWLEDGE-MERGED/)
    assert.match(add('team', '접속 절차', '다른 쪽 사실', '--source', 's', '--fix', 'team/b.md').stdout, /KNOWLEDGE-ADDED/)
    assert.match(add('team', '접속 절차', '새 사실', '--source', 's').stdout, /KNOWLEDGE-ADDED/)
    assert.equal(files().length, 3)
  })

  test('--fix 와 --repo-doc 을 함께 주거나 --fix 가 비면 사용법 오류이고 저장하지 않는다', () => {
    assert.equal(add('team', '주제', '사실', '--fix', 'team/a.md', '--repo-doc', 'docs/a.md').code, 2)
    assert.equal(add('team', '주제', '사실', '--fix', ' ').code, 2)
    assert.equal(files().length, 0)
  })

  test('고칠 쪽 경로에 비밀값 꼴이 있으면 저장하지 않고 칸 이름만 알린다', () => {
    const done = add('team', '주제', '사실', '--fix', 'team/owner@example.com.md')
    assert.equal(done.code, 1)
    assert.match(done.stdout, /^KNOWLEDGE-SECRET 고칠 쪽 /m)
    assert.doesNotMatch(done.stdout + done.stderr, /owner@example\.com/)
    assert.equal(files().length, 0)
  })
})

describe('지식 파일 거두기', () => {
  const filesDir = () => join(repo, '.orch', 'from-workers', 'knowledge')
  const note = (name: string, text: string) => {
    mkdirSync(filesDir(), { recursive: true })
    writeFileSync(join(filesDir(), name), text)
  }

  test('harvest 가 옮기지 않은 파일을 내고, moved 로 표시하면 다음 harvest 에서 빠진다', () => {
    note('deploy.md', '배포 절차')
    note('dns.md', 'DNS 절차')
    const id = add('team', '배포 절차', '운영 담당에게 요청한다', '--source', '실측 2026-12-14').stdout.trim().split(' ')[1]
    assert.deepEqual(run(['harvest']), { code: 0, stdout: `KNOWLEDGE-FILE ${join(filesDir(), 'deploy.md')}\nKNOWLEDGE-FILE ${join(filesDir(), 'dns.md')}\n`, stderr: '' })
    const moved = run(['moved', '--file', join(filesDir(), 'deploy.md'), '--id', id])
    assert.equal(moved.code, 0, moved.stderr)
    assert.match(moved.stdout, /^KNOWLEDGE-MOVED deploy\.md [0-9a-f]{8}\n$/)
    const none = run(['moved', '--file', join(filesDir(), 'dns.md'), '--none', '이미 맥락 문서에 있다'])
    assert.equal(none.code, 0, none.stderr)
    assert.deepEqual(run(['harvest']), { code: 0, stdout: '', stderr: '' })
  })

  test('없는 후보 id 와 폴더 밖 파일은 1, 빠진 --file 이나 --id 와 --none 을 함께 주면 2 다', () => {
    note('a.md', '메모')
    const missing = run(['moved', '--file', join(filesDir(), 'a.md'), '--id', '2026-12-14-zzzzzzzz'])
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /^KNOWLEDGE-MOVE-REFUSED 없는 후보 id 다/)
    writeFileSync(join(repo, 'outside.md'), '밖')
    assert.equal(run(['moved', '--file', join(repo, 'outside.md'), '--none', '이유']).code, 1)
    assert.equal(run(['moved', '--none', '이유']).code, 2)
    assert.equal(run(['moved', '--file', join(filesDir(), 'a.md'), '--id', 'x', '--none', '이유']).code, 2)
    assert.equal(run(['moved', '--file', join(filesDir(), 'a.md')]).code, 2)
  })

  test('옮김 기록이 깨졌으면 harvest 가 KNOWLEDGE-FILE-ERROR 와 1 로 끝난다', () => {
    note('a.md', '메모')
    mkdirSync(join(repo, '.orch', 'state'), { recursive: true })
    writeFileSync(join(repo, '.orch', 'state', 'knowledge-harvest.json'), '{깨짐')
    const got = run(['harvest'])
    assert.equal(got.code, 1)
    assert.match(got.stdout, /^KNOWLEDGE-FILE-ERROR /)
  })
})
