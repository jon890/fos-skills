// 넘겨받은 기능을 원래 맥으로 되돌릴 때 하던 변경을 push 하는 규칙(다른 브랜치, push 전 커밋, 비공개 낱말 검사, push 거절)을 본다.
// 준비 도구는 handoff-world.ts 에 있다. worker 멈춤과 보내기는 handoff-return.spec.ts 가 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { readRecords } from '../lib/distribution/handoff-records.ts'
import { BOARD, handoff, syncA, ok, rawBox, handedOver, giveBack, pullAsked, remoteLog } from '../../tests/helpers/handoff-world.ts'

describe('넘겨받은 기능을 원래 맥으로 되돌릴 때 하던 변경을 push 한다', () => {
  test('항목에 브랜치가 다른 worker 가 함께 있으면 그 브랜치의 변경도 push 하고 요약에 브랜치 이름을 적는다', () => {
    const w = handedOver()
    const wtFollow = join(w.root, 'wt-follow')
    const made = spawnSync('git', ['worktree', 'add', '-q', '-b', 'feat/x-follow', wtFollow, 'feat/x'], { cwd: w.b.repo, env: w.b.env, encoding: 'utf8' })
    assert.equal(made.status, 0, made.stderr)
    const added = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', BOARD, 'worker-add', 'issue-7', 'follow', '--worktree', 'wt-follow', '--branch', 'feat/x-follow', '--file', w.b.board],
      { env: w.b.env, encoding: 'utf8' },
    )
    assert.equal(added.status, 0, added.stderr)
    writeFileSync(join(w.wtB, 'unfinished.txt'), '구현 worker 가 하던 일\n')
    writeFileSync(join(wtFollow, 'follow.txt'), '후속 worker 가 하던 일\n')
    const back = giveBack(w)
    ok(back)
    assert.equal(
      String(back.stdout)
        .split('\n')
        .filter((line) => line.startsWith('HANDOFF-WIP ')).length,
      2,
      String(back.stdout),
    )
    assert.equal(remoteLog(w), 'wip: issue-7 원래 맥으로 되돌림')
    const follow = spawnSync('git', ['ls-remote', 'origin', 'refs/heads/feat/x-follow'], { cwd: w.a.repo, env: w.a.env, encoding: 'utf8' })
    assert.match(follow.stdout, /refs\/heads\/feat\/x-follow/, '다른 브랜치도 GitHub 에 있다')
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: wtFollow, env: w.b.env, encoding: 'utf8' }).stdout, '', '커밋하지 않은 변경이 남지 않는다')
    // 보드는 나중에 더한 worker 의 브랜치를 항목의 대표 브랜치로 둔다. 인계 메시지는 대표 브랜치를 전하고 나머지는 요약에 적는다
    const request = rawBox(w).messages.at(-1)!.body
    assert.match(request, /^branch: feat\/x-follow$/m)
    assert.match(request, /사용자 요청으로 맥으로 가져온다\. 함께 push 한 브랜치: feat\/x\.$/)
  })

  test('워크트리는 깨끗하고 push 하지 않은 커밋만 있으면 진행 중 커밋 없이 그 커밋을 push 하고 되돌린다', () => {
    const w = handedOver()
    const done = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'home work'], { cwd: w.wtB, env: w.b.env, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    const back = giveBack(w)
    ok(back)
    assert.doesNotMatch(String(back.stdout), /HANDOFF-WIP/)
    assert.match(String(back.stdout), /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
    assert.equal(remoteLog(w), 'home work')
  })

  test('worker 가 이미 커밋해 둔 push 전 커밋도 비공개 낱말 검사에 걸리면 push 하지 않는다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'config.txt'), 'secretword 설정\n')
    for (const args of [
      ['add', '-A'],
      ['commit', '-q', '--no-verify', '-m', 'worker commit'],
    ]) {
      const done = spawnSync('git', args, { cwd: w.wtB, env: w.b.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: /m)
    assert.equal(remoteLog(w), 'work', '워크트리가 깨끗해도 걸린 커밋은 GitHub 에 올리지 않는다')
    assert.match(rawBox(w).messages.at(-1)!.body, /^reason: private-words$/m)
    assert.doesNotMatch(rawBox(w).messages.at(-1)!.body, /secretword|config\.txt/)
  })

  test('push 가 거절되면 되돌리지 않고 넘긴 맥에 push 실패를 알리며, 준비 표시는 남긴다', () => {
    const w = handedOver()
    // 그 사이 GitHub 브랜치에 다른 커밋이 올라가 이 워크트리의 push 가 거절된다
    for (const args of [
      ['commit', '-q', '--allow-empty', '-m', 'other'],
      ['push', '-q', 'origin', 'feat/x'],
    ]) {
      const done = spawnSync('git', args, { cwd: w.worktree, env: w.a.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    writeFileSync(join(w.wtB, 'half.txt'), '하던 일\n')
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ /m)
    assert.equal(remoteLog(w), 'other', 'GitHub 브랜치는 그대로다')
    const notice = rawBox(w).messages.at(-1)!
    assert.match(notice.subject, /^\[orch 되돌림 실패\] ho-/)
    assert.match(notice.body, /^reason: push$/m)
    assert.equal(readRecords(w.b.repo).find((r) => r.role === 'send')?.state, 'preparing')
    // 다음 --sync 가 같은 이유로 다시 실패해도 넘긴 맥에는 한 번만 알린다
    const count = rawBox(w).messages.length
    assert.equal(giveBack(w).status, 1)
    assert.equal(rawBox(w).messages.length, count, '같은 실패 이유를 다시 보내지 않는다')
  })

  test('진행 중 변경이 비공개 낱말 검사에 걸리면 push 하지 않고 넘긴 맥에 걸렸다는 사실만 알린다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'half.txt'), 'secretword 설정\n')
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: /m)
    assert.equal(remoteLog(w), 'work', 'GitHub 브랜치는 그대로다')
    assert.equal(readFileSync(join(w.wtB, 'half.txt'), 'utf8'), 'secretword 설정\n', '워크트리의 변경은 그대로 둔다')
    const notice = rawBox(w).messages.at(-1)!
    assert.match(notice.subject, /^\[orch 되돌림 실패\] ho-/)
    assert.doesNotMatch(notice.body, /secretword|half\.txt/, '걸린 글과 파일 이름은 보내지 않는다')
    assert.equal(readRecords(w.b.repo).find((r) => r.role === 'send')?.state, 'preparing', '준비 표시가 남아 루프가 멈춘 worker 를 되살리지 않는다')
    const told = syncA(w)
    assert.match(String(told.stdout), /^HANDOFF-RETURN-FAILED feat-a ho-\S+ mac-b 가 되돌리지 못했다: 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다/m)
    // 걸린 글을 고친 뒤 같은 명령을 다시 부르면 이어 간다
    writeFileSync(join(w.wtB, 'half.txt'), '고친 설정\n')
    const again = giveBack(w)
    ok(again)
    assert.match(String(again.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test('사람 없는 인스턴스에 비공개 낱말 목록이 없으면 worker 를 멈추지 않고 push 와 인계도 하지 않는다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'half.txt'), '하던 일\n')
    pullAsked(w)
    const back = handoff({ ...w.b, env: { ...w.b.env, ORCH_PRIVATE_WORDS: join(w.root, 'no-words.txt') } }, 'issue-7', '--return')
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 비공개 낱말 목록이 없어 push 하지 않았다$/m)
    assert.equal(rawBox(w).closed, undefined)
    assert.equal(remoteLog(w), 'work')
    assert.match(rawBox(w).messages.at(-1)!.subject, /^\[orch 되돌림 실패\] /)
  })
})
