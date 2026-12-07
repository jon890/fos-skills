// delete_trash 의 명령 경계 테스트. 임시 홈의 .Trash 안 항목만 지운다.

import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { Sandbox, write } from './helpers.ts'

function setup() {
  const box = new Sandbox()
  const trash = join(box.home, '.Trash')
  mkdirSync(trash, { recursive: true })
  // 조사 목록의 식별 값. survey_system.ts 가 쓰는 값과 같은 꼴이다
  const id = (path: string) => {
    const st = lstatSync(path, { bigint: true })
    return { dev: String(st.dev), ino: String(st.ino), mtime_ms: Number(st.mtimeMs), birthtime_ns: String(st.birthtimeNs) }
  }
  // 휴지통 맨 위 항목 하나(파일)와 조사 목록의 항목
  const file = (name: string, body = 'x') => write(join(trash, name), body)
  const item = (name: string, size = 1024) => ({ name, size_bytes: size, ...id(join(trash, name)) })
  const input = (items: object[], base = trash) => write(join(box.root, 't.json'), JSON.stringify({ base, items }))
  const run = (items: object[], args: string[] = [], base = trash) => box.run('delete_trash', [input(items, base), ...args])
  return { box, trash, file, item, input, run, id }
}

describe('dry-run 과 --apply', () => {
  test('dry-run 은 지우지 않고 삭제 예정만 보인다', () => {
    const { trash, file, item, run } = setup()
    const path = file('a.txt')
    const done = run([item('a.txt', 2048)])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith('## dry-run (변경 없음, 실제 삭제는 --apply)\n'), done.stdout)
    assert.ok(done.stdout.includes(`[삭제 예정]     2K  ${join(trash, 'a.txt')}\n`), done.stdout)
    assert.ok(existsSync(path))
  })

  test('--apply 는 목록의 항목만 지우고, 조사 뒤 들어온 항목은 남기고 개수를 알린다', () => {
    const { trash, file, item, run } = setup()
    const listed = file('before.txt')
    const dirItem = write(join(trash, 'dir', 'inner.txt'), 'z')
    const items = [item('before.txt'), item('dir')]
    const late = file('late.txt')
    const done = run(items, ['--apply'])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith('## 실행\n'), done.stdout)
    assert.ok(!existsSync(listed) && !existsSync(dirItem))
    assert.ok(existsSync(late), '조사 뒤 들어온 항목은 지우지 않는다')
    assert.ok(done.stdout.includes('목록에 없어 건드리지 않은 항목 1개'), done.stdout)
    assert.ok(done.stdout.includes('\n## 합계\n   2개'), done.stdout)
  })

  test('폴더 안의 링크는 따라가지 않고 링크만 지운다', () => {
    const { box, trash, item, run } = setup()
    const outside = write(join(box.root, 'outside', 'keep.txt'), 'k')
    mkdirSync(join(trash, 'folder'))
    symlinkSync(join(box.root, 'outside'), join(trash, 'folder', 'link'))
    const done = run([item('folder')], ['--apply'])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(!existsSync(join(trash, 'folder')))
    assert.ok(existsSync(outside), '링크가 가리키는 바깥 파일은 남는다')
  })
})

describe('지우기 직전 재확인', () => {
  test('같은 이름으로 다른 항목이 다시 들어와 수정 시각이 달라지면 남긴다', () => {
    const { trash, file, item, run } = setup()
    const path = file('a.txt')
    const it = item('a.txt')
    const later = Date.now() / 1000 + 100
    utimesSync(path, later, later)
    const done = run([it], ['--apply'])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes(`[유지]     1K  ${join(trash, 'a.txt')}  조사 뒤 항목이 바뀌었다`), done.stdout)
    assert.ok(existsSync(path))
  })

  test('같은 이름과 수정 시각을 가진 다른 파일이 들어와도 inode 가 다르면 남긴다', () => {
    const { trash, file, item, run, id } = setup()
    const path = file('a.txt', 'original')
    const it = item('a.txt')
    // 복원한 뒤 같은 이름으로 다른 파일을 넣고 수정 시각을 원본에 맞춘다
    rmSync(path)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30) // 커널 시각 해상도(수 ms)보다 길게 쉰다
    file('a.txt', 'another file')
    utimesSync(path, (it.mtime_ms + 0.5) / 1000, (it.mtime_ms + 0.5) / 1000) // 밀리초 한가운데로 맞춰 반올림 오차를 피한다
    assert.equal(id(path).mtime_ms, it.mtime_ms, '수정 시각은 같게 맞췄다')
    const done = run([it], ['--apply'])
    assert.equal(done.code, 0, done.stderr)
    // 파일 시스템이 지운 inode 를 곧바로 다시 쓰면(리눅스 ext4 등) 생성 시각이 다른 것으로 가린다
    assert.ok(done.stdout.includes('[유지]'), done.stdout)
    assert.ok(done.stdout.includes('조사 때와 다른 항목이다') || done.stdout.includes('조사 뒤 항목이 바뀌었다'), done.stdout)
    assert.ok(existsSync(path), '승인받지 않은 파일은 지우지 않는다')
  })

  test('이미 없는 항목은 유지로 알리고 실패로 세지 않는다', () => {
    const { item, file, run } = setup()
    const path = file('gone.txt')
    const it = item('gone.txt')
    run([it], ['--apply'])
    assert.ok(!existsSync(path))
    const again = run([it], ['--apply'])
    assert.equal(again.code, 0, again.stderr)
    assert.ok(again.stdout.includes('  이미 없다\n'), again.stdout)
  })

  test('휴지통 바로 아래가 아닌 이름은 지우지 않고 남긴다', () => {
    const { box, trash, file, run, id } = setup()
    const outside = write(join(box.home, 'precious.txt'), 'p')
    file('ok.txt')
    for (const name of ['../precious.txt', 'sub/../../precious.txt', '..', '.', '']) {
      const done = run([{ name, size_bytes: 1, ...id(outside) }], ['--apply'])
      assert.equal(done.code, 0, `${name}: ${done.stderr}`)
      assert.ok(done.stdout.includes('[유지]'), `${name}: ${done.stdout}`)
      assert.ok(existsSync(outside) && existsSync(trash), name)
    }
  })
})

describe('입력 검사', () => {
  test('기준 폴더가 이 맥의 ~/.Trash 가 아니면 2 이고 아무것도 지우지 않는다', () => {
    const { box, file, item, run } = setup()
    const path = file('a.txt')
    const other = join(box.root, 'other', '.Trash')
    mkdirSync(other, { recursive: true })
    for (const base of [other, join(box.home, 'projects')]) {
      const done = run([item('a.txt')], ['--apply'], base)
      assert.equal(done.code, 2, done.stderr)
      assert.ok(done.stderr.includes('입력을 읽을 수 없다'), done.stderr)
      assert.ok(existsSync(path))
    }
  })

  test('형식이 틀리면 2 이고 아무것도 지우지 않는다', () => {
    const { box, trash, file, item, run } = setup()
    const path = file('a.txt')
    const cases: object[][] = [[{ name: 1, mtime_ms: 1 }], [{ name: 'a.txt' }], [item('a.txt'), { name: 'b.txt', mtime_ms: 'x' }], [{ ...item('a.txt'), ino: undefined }]]
    for (const items of cases) {
      const done = run(items, ['--apply'])
      assert.equal(done.code, 2, done.stderr)
      assert.ok(existsSync(path))
    }
    const broken = write(join(box.root, 'b.json'), JSON.stringify({ base: trash }))
    assert.equal(box.run('delete_trash', [broken, '--apply']).code, 2)
    assert.equal(box.run('delete_trash', [join(box.root, 'none.json')]).code, 2)
  })

  test('인자 없이 부르면 사용법 오류이고 -h 는 도움말이다', () => {
    const { box } = setup()
    assert.equal(box.run('delete_trash', []).code, 2)
    const help = box.run('delete_trash', ['-h'])
    assert.equal(help.code, 0)
    assert.ok(help.stdout.startsWith('usage: '))
  })
})
