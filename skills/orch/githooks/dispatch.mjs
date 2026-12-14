#!/usr/bin/env node
// orch 가 worker 워크트리에 거는 git 훅 본체다. 워크트리의 훅 폴더(<git 관리 폴더>/orch-hooks)에 복사되고,
// 훅 이름마다 이 파일을 가리키는 심볼릭 링크로 불린다. 거는 일과 훅 폴더 구성은 scripts/lib/launch/commit-check.ts 가 소유한다.
// 선택 이유는 docs/adr/036-worker-commit-korean-check.md 다.
//
// 타입 문법 없는 ESM 이고 Node 내장 모듈만 쓴다. 확장자가 .mjs 라 대상 저장소 package.json 의 type 과 상관없이 ESM 으로 읽힌다.
// 훅 이름은 불린 경로(process.argv[1])의 파일 이름이다. 심볼릭 링크로 불려도 그 값은 링크 이름이고, 훅 폴더는 실체 경로의 폴더다.
//
// 하는 일
//     1. 훅 이름이 pre-commit 이면 한국어 검사를 한다. 옆의 korean-check/scripts/check.ts --staged 를 부른다.
//        - 종료 코드가 1 이고 금지어나 가독성 실패 줄이 있으면 출력과 안내를 stderr 에 내고 1 로 끝난다. 원래 훅은 부르지 않는다.
//        - 0 이면 출력(경고)이 있을 때만 stderr 에 내고 이어 간다.
//        - 그 밖(2, 신호, 실행 실패, 발견 줄 없는 1)은 검사기가 돌지 못한 것이다. 검사기 사본이 없거나 node 가 MIN_NODE 보다 낮은 것도 같다.
//          이때 .md 를 스테이징한 커밋이면 원인과 끄는 방법을 stderr 에 내고 1 로 거절한다. 검사 없이 한국어 문서가 커밋되지 않게 한다.
//          스테이징한 .md 가 없으면 한 줄로 알리고 이어 간다. 스테이징한 파일을 읽지 못해도 거절한다.
//          node 는 잡지 않은 예외에도 1 을 내므로 발견 줄과 stderr 의 Node 버전 줄을 함께 본다.
//        - 머지, 리베이스, cherry-pick, revert 가 진행 중이면 검사하지 않는다. 그때 스테이징된 줄은 다른 브랜치에서 온 것이다.
//        - 자식 환경에서 KOREAN_STYLE_RULES, KOREAN_CHECK_ALLOW 는 지운다. 사본의 규칙과 저장소의 예외 파일을 읽게 한다.
//     2. 훅 이름이 pre-commit 이나 commit-msg 면 비공개 낱말 검사를 한다. 옆의 private-words.ts 사본을 부른다(인자 pre-commit, 또는 commit-msg 와 메시지 파일).
//        검사의 뜻과 출력은 scripts/lib/private-words.ts 머리 주석이 소유한다. 한국어 검사에서 거절했으면 부르지 않는다.
//        - 목록(~/.config/orch/private-words.txt, ORCH_PRIVATE_WORDS 가 있으면 그 경로)에 낱말이 없고 머신 정책에 상대 장치 이름(peers[].devices)도 없으면 부르지 않는다.
//          목록과 정책을 쓰지 않는 사용자의 커밋에 node 를 더 띄우지 않는다. 목록이 비어도 장치 이름이 있으면 부른다.
//        - 종료 코드 0 은 이어 가고, 1 이고 거절 첫 줄(`orch 커밋 검사: 비공개 낱말 목록(`)이 있으면 출력을 그대로 둔 채 1 로 거절한다.
//        - 그 밖(2, 신호, 실행 실패, 거절 줄 없는 1, 사본 없음, 낮은 node)은 검사하지 못한 것이다. 목록이 있으므로 원인과 함께 1 로 거절한다.
//          공개 저장소에 값이 새는 비용이 커밋을 다시 하는 비용보다 크다(스펙 DECISION5 와 같은 판단).
//        - pre-commit 은 머지가 진행 중(MERGE_HEAD)일 때만 보지 않는다. 그때 스테이징된 줄은 다른 브랜치에서 온 것이다.
//          리베이스, cherry-pick, revert 중에는 본다. 충돌을 풀며 새로 쓴 줄과 edit 단계의 amend 도 검사받게 하려는 것이다.
//     3. pre-push 면 로컬에 받아 둔 origin 기준 브랜치와 HEAD 를 비교해 새 계획 폴더를 stderr 에 알린다. push 는 계속한다.
//     4. 모든 훅 이름에서 저장소가 원래 쓰던 훅을 같은 인자와 표준 입출력으로 부르고 그 종료 코드로 끝난다.
//        git 은 core.hooksPath 가 있으면 원래 폴더를 보지 않으므로 여기서 이어 부른다.
//        - 원래 훅 폴더: `git config --show-scope --get-all core.hooksPath` 에서 범위가 system, global, local 인 마지막 값이다.
//          워크트리 범위(이 훅 폴더를 가리킨다)와 명령줄 범위는 뺀다. 상대 경로는 작업 디렉터리(워크트리 최상위) 기준이다.
//          그런 값이 없으면 <공통 git 폴더>/hooks 다. 실행할 때마다 다시 읽으므로 워크트리를 만든 뒤 설치된 훅도 불린다.
//        - 그 폴더가 이 훅 폴더 자신이거나, 훅 파일이 없거나 실행 권한이 없으면 부르지 않는다. git 도 실행 권한 없는 훅은 무시한다.
//        - shebang 없는 훅(ENOEXEC)은 git 처럼 /bin/sh 로 한 번 더 부른다.
//        - 원래 훅에는 환경 변수 ORCH_GITHOOK 에 「훅 폴더:훅 이름」 을 넣어 넘긴다. 같은 값을 받은 채 불리면 원래 훅이
//          이 훅을 다시 부른 것이라 아무것도 하지 않고 0 으로 끝난다(`git rev-parse --git-path hooks` 로 다음 훅을 찾는 훅).
//          표시는 원래 훅의 자식 프로세스에도 전달된다. 원래 pre-commit 이 같은 워크트리에서 git commit 을 다시 하면 그 안쪽 커밋은 검사하지 않는다.
//
// 판단은 runHook(ctx) 하나에 있다. 자식 프로세스는 ctx.exec 하나로만 띄우고, 테스트는 가짜 exec 를 넣어 부른다(githooks/dispatch.spec.ts).
// 이 파일을 실행 파일로 불렀을 때(훅 이름 링크나 dispatch.mjs 자체)만 지금 프로세스의 값으로 runHook 을 돌린다.
//
// 종료 코드: 0 이어 간다, 1 금지어나 비공개 낱말이 있거나 검사기가 돌지 못해 커밋을 거절했거나 원래 훅을 실행하지 못했다, 그 밖은 원래 훅의 종료 코드(신호면 128 + 신호 번호)

import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, constants as osConstants, userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MIN_NODE = [24, 0]
const BANNED_ROW = /: 금지어 "/
const READABILITY_ROW = /:\d+  실패 \[(?:TILDE|DASH|QUOTE|DOT)\]/
const CRASHED = /^Node\.js v\d/m
const PRIVATE_REFUSED = 'orch 커밋 검사: 비공개 낱말 목록('
const IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
const MAX_BUFFER = 256 * 1024 * 1024

// 지금 프로세스의 값으로 만든 ctx. exec 는 spawnSync(command, args, opts) 와 같은 꼴의 결과를 낸다
export function processContext(argv1 = process.argv[1]) {
  return {
    hooks: dirname(realpathSync(argv1)),
    name: basename(argv1),
    args: process.argv.slice(2),
    env: process.env,
    cwd: process.cwd(),
    execPath: process.execPath,
    nodeVersion: process.versions.node,
    home: homedir(),
    userHome: userInfo().homedir,
    exec: spawnSync,
    write: (text) => process.stderr.write(text),
  }
}

// ctx 의 칸: hooks(훅 폴더 실체 경로), name(훅 이름), args, env, cwd, execPath, nodeVersion, home(homedir), userHome(userInfo 의 홈), exec, write
export function runHook(ctx) {
  const { hooks: HOOKS, name: NAME, args: ARGS } = ctx
  const MARK = `${HOOKS}:${NAME}`

  function say(text) {
    ctx.write(`${text}\n`)
  }

  function spawn(command, args, opts = {}) {
    return ctx.exec(command, args, { cwd: ctx.cwd, env: ctx.env, ...opts })
  }

  function git(args) {
    const done = spawn('git', args, { encoding: 'utf8' })
    return done.status === 0 ? done.stdout.trim() : null
  }

  function nodeTooOld() {
    const [major, minor] = ctx.nodeVersion.split('.').map(Number)
    return major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])
  }

  // 스테이징한 .md 가 있는가. 읽지 못하면 null 이다
  function stagedMarkdown() {
    const done = spawn('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=AMRT', '--', '*.md'], { encoding: 'utf8', maxBuffer: MAX_BUFFER })
    return done.status === 0 ? done.stdout.split('\0').some(Boolean) : null
  }

  // 검사기가 돌지 못했다. .md 를 스테이징한 커밋이면 거절(1)하고, 없으면 알리기만 한다(0)
  function broken(reason, detail = '') {
    const staged = stagedMarkdown()
    if (staged === false) {
      say(`orch 커밋 검사: ${reason}. 스테이징한 .md 가 없어 그대로 커밋한다`)
      return 0
    }
    say(`orch 커밋 검사: ${reason}`)
    if (detail) say(detail)
    say(staged === null ? '스테이징한 파일을 읽지 못해 커밋하지 않았다.' : '한국어 검사 없이 .md 를 커밋할 수 없어 커밋하지 않았다.')
    say('--no-verify 로 넘기지 않고 코디네이터에게 위 원인을 알린다.')
    say('이 저장소에서 검사를 끄려면 코디네이터가 `orch config set worker.commit_check false --json` 을 한 뒤 worker 를 다시 띄운다.')
    return 1
  }

  function inProgress() {
    const gitDir = git(['rev-parse', '--absolute-git-dir'])
    return Boolean(gitDir && IN_PROGRESS.some((name) => existsSync(join(gitDir, name))))
  }

  // 0 이어 간다, 1 검사에서 실패했거나 검사기가 돌지 못해 거절한다
  function koreanCheck() {
    if (inProgress()) return 0
    const checker = join(HOOKS, 'korean-check', 'scripts', 'check.ts')
    if (!existsSync(checker)) return broken('한국어 검사기 사본이 없다')
    if (nodeTooOld()) return broken(`Node ${ctx.nodeVersion} 은 한국어 검사기를 돌리지 못한다`)
    const env = { ...ctx.env }
    delete env.KOREAN_STYLE_RULES
    delete env.KOREAN_CHECK_ALLOW
    const done = spawn(ctx.execPath, [checker, '--staged'], { encoding: 'utf8', env, maxBuffer: MAX_BUFFER })
    const report = `${done.stdout ?? ''}${done.stderr ?? ''}`.trim()
    const banned = BANNED_ROW.test(done.stdout ?? '')
    const readability = READABILITY_ROW.test(done.stdout ?? '')
    if (done.status === 1 && !done.error && !CRASHED.test(done.stderr ?? '') && (banned || readability)) {
      say(report)
      if (readability) say('한국어 문서에 가독성 문제가 있어 커밋하지 않았다. 위에 표시된 줄을 고쳐 다시 스테이징한 뒤 커밋한다.')
      if (banned) {
        say('한국어 문서에 금지어가 있어 커밋하지 않았다. 권장 표현으로 고쳐 다시 스테이징한 뒤 커밋한다.')
        say('--no-verify 로 넘기지 않는다. 고유명사라 그대로 써야 하면 .claude/korean-check-allow.txt 에 적는다.')
      }
      return 1
    }
    if (done.status === 0) {
      if (report) say(`${report}\n위 경고는 커밋을 막지 않는다. 문맥을 보고 고칠지 판단한다.`)
      return 0
    }
    return broken('한국어 검사기가 돌지 못했다', report || done.error?.message || '')
  }

  // 목록에 낱말이 한 줄이라도 있는가. 읽는 규칙은 private-words.ts 의 readListedWords 와 같다
  function hasListedWords() {
    try {
      return readFileSync(ctx.env.ORCH_PRIVATE_WORDS || join(ctx.home, '.config', 'orch', 'private-words.txt'), 'utf8')
        .split(/\r?\n/)
        .some((line) => line.trim() && !line.trim().startsWith('#'))
    } catch {
      return false
    }
  }

  // 머신 정책에 상대 장치 이름이 하나라도 있는가. 정책 자리와 읽는 규칙은 private-words.ts 의 devicePolicyPath, readDeviceWords 와 같다
  function hasDeviceWords() {
    const dir = join(ctx.userHome, '.config', 'orch')
    const fresh = join(dir, 'peer-boundary.json')
    const old = join(dir, 'multi-mac.json')
    const file = ctx.env.ORCH_MULTI_MAC_POLICY || (!existsSync(fresh) && existsSync(old) ? old : fresh)
    try {
      const peers = JSON.parse(readFileSync(file, 'utf8'))?.peers
      return Array.isArray(peers) && peers.some((peer) => Array.isArray(peer?.devices) && peer.devices.some((d) => typeof d === 'string' && d.trim()))
    } catch {
      return false
    }
  }

  function hasPrivateWords() {
    return hasListedWords() || hasDeviceWords()
  }

  function privateBroken(reason, detail = '') {
    say(`orch 커밋 검사: ${reason}`)
    if (detail) say(detail)
    say('비공개 낱말 목록이 있는데 검사하지 못해 커밋하지 않았다. --no-verify 로 넘기지 않고 코디네이터에게 위 원인을 알린다.')
    return 1
  }

  // 0 이어 간다, 1 비공개 낱말이 있거나 검사하지 못해 거절한다
  function privateCheck() {
    if (!hasPrivateWords()) return 0
    const gitDir = git(['rev-parse', '--absolute-git-dir'])
    if (NAME === 'pre-commit' && gitDir && existsSync(join(gitDir, 'MERGE_HEAD'))) return 0
    const checker = join(HOOKS, 'private-words.ts')
    if (!existsSync(checker)) return privateBroken('비공개 낱말 검사기 사본이 없다')
    if (nodeTooOld()) return privateBroken(`Node ${ctx.nodeVersion} 은 비공개 낱말 검사기를 돌리지 못한다`)
    const done = spawn(ctx.execPath, [checker, NAME, ...ARGS.slice(0, 1)], { encoding: 'utf8', maxBuffer: MAX_BUFFER })
    const report = `${done.stdout ?? ''}${done.stderr ?? ''}`.trim()
    if (done.status === 0) return 0
    if (done.status === 1 && report.includes(PRIVATE_REFUSED)) {
      say(report)
      return 1
    }
    return privateBroken('비공개 낱말 검사기가 돌지 못했다', report || done.error?.message || '')
  }

  function warnPlanFolders() {
    const checker = join(HOOKS, 'plan', 'plan_folders.ts')
    const prefix = 'refs/remotes/origin/'
    const remoteHead = git(['symbolic-ref', '--quiet', `${prefix}HEAD`])
    const base = remoteHead?.startsWith(prefix) ? remoteHead.slice(prefix.length) : 'main'
    // 표준 입력은 원래 pre-push 훅에 남긴다. 비교에는 로컬 ref 를 써서 네트워크 호출을 더하지 않는다.
    const done = spawn(ctx.execPath, [checker, '--base', base, '--no-fetch'], { encoding: 'utf8', timeout: 10_000 })
    if (done.status === 0) return
    const detail = (done.status === 1 && done.stdout ? done.stdout : done.error?.message || done.stderr || done.signal || '').trim()
    const label = done.status === 1 && done.stdout ? '새 계획 폴더가 있다' : '계획 폴더를 검사하지 못했다'
    say(`orch push 경고: ${label}`)
    if (detail) say(detail)
  }

  function originalHooksDir() {
    const scoped = spawn('git', ['config', '--show-scope', '--type=path', '--get-all', 'core.hooksPath'], { encoding: 'utf8' })
    let value = ''
    if (scoped.status === 0) {
      for (const row of scoped.stdout.split('\n')) {
        const tab = row.indexOf('\t')
        if (tab > 0 && ['system', 'global', 'local'].includes(row.slice(0, tab))) value = row.slice(tab + 1)
      }
    }
    if (value) return resolve(ctx.cwd, value)
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
    return common ? join(common, 'hooks') : null
  }

  function isExecutableFile(path) {
    try {
      if (!statSync(path).isFile()) return false
      accessSync(path, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }

  function forward() {
    const dir = originalHooksDir()
    if (!dir) return 0
    let real
    try {
      real = realpathSync(dir)
    } catch {
      return 0
    }
    if (real === HOOKS) return 0
    const hook = join(dir, NAME)
    if (!isExecutableFile(hook)) return 0
    const env = { ...ctx.env, ORCH_GITHOOK: MARK }
    let done = spawn(hook, ARGS, { stdio: 'inherit', env })
    if (done.error?.code === 'ENOEXEC') done = spawn('/bin/sh', [hook, ...ARGS], { stdio: 'inherit', env })
    if (done.error) {
      say(`orch 커밋 검사: 원래 훅을 실행하지 못했다: ${hook}: ${done.error.message}`)
      return 1
    }
    if (done.signal) return 128 + (osConstants.signals[done.signal] ?? 0)
    return done.status ?? 1
  }

  function ownChecks() {
    if (NAME === 'pre-commit') return koreanCheck() || privateCheck()
    if (NAME === 'commit-msg') return privateCheck()
    if (NAME === 'pre-push') warnPlanFolders()
    return 0
  }

  return ctx.env.ORCH_GITHOOK === MARK ? 0 : ownChecks() || forward()
}

// 훅 이름 링크로 불려도 Node 는 실체 경로로 모듈을 읽으므로, 불린 경로의 실체가 이 파일이면 실행 파일로 불린 것이다
function isEntry() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) process.exitCode = runHook(processContext())
