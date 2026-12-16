#!/usr/bin/env node
// 이 저장소의 git 훅을 .git/hooks 에 건다.
//
// .git/hooks 는 커밋되지 않는다. 훅을 거기에만 두면 다시 clone 했을 때 조용히 사라진다.
// 실물은 githooks/ 에 두고 이 명령으로 연결한다. githooks/ 의 확장자 없는 파일(훅 진입)만 걸고,
// 진입이 부르는 본체(<훅>.ts)는 걸지 않는다.
//
// 워크트리에서 실행해도 맞게 걸리도록 git 에게 경로를 물어 받는다. 이 저장소는 worktrees/ 를 실제로 쓴다.
//   - 워크트리의 .git 은 디렉터리가 아니라 파일이라 <워크트리>/.git/hooks 는 만들 수 없다.
//   - .git/hooks 는 워크트리끼리 공유하므로, 링크 대상도 워크트리가 아닌 원본 체크아웃이어야 한다.
//     임시 워크트리를 가리키면 그것을 지우는 순간 훅이 끊긴다.
//
// 사용: node githooks/install.ts
// 출력: 건 훅마다 `  걸었다: <이름>`
// missingHooks 는 테스트 실행기(run-tests.ts)가 훅이 안 걸린 상태를 알릴 때 쓴다.
// 종료 코드: 0 걸었다, 2 원본 체크아웃에 githooks/ 가 없다, 그 밖은 git 이 공용 폴더를 알려 주지 못했을 때 git 의 종료 코드

import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDir, isFile } from '../scripts/lib/skill_paths.ts'
import { isMainModule } from '../scripts/lib/is-main.ts'

const HERE = join(import.meta.dirname, '..')

type HookDirs = { src: string; dst: string }

// 원본 체크아웃의 githooks/ 와 공유 .git/hooks 경로. git 이 공용 폴더를 알려 주지 못하면 git 의 결과를 그대로 낸다
function hookDirs(cwd: string, run: typeof spawnSync): HookDirs | { status: number; stderr: string } {
  const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' })
  if (common.error || common.status !== 0) return { status: common.status ?? 1, stderr: common.stderr ?? `${common.error}\n` }
  const commonDir = common.stdout.trim()
  return { src: join(dirname(commonDir), 'githooks'), dst: join(commonDir, 'hooks') }
}

// githooks/ 의 확장자 없는 파일(훅 진입) 이름
function hookNames(src: string): string[] {
  return readdirSync(src)
    .sort()
    .filter((name) => !name.includes('.') && isFile(join(src, name)))
}

// cwd 가 githooks/ 를 둔 저장소인데 .git/hooks 에 그 훅으로 이어진 링크가 없는 훅 이름. 저장소가 아니거나 githooks/ 가 없으면 빈 목록이다
export function missingHooks(cwd: string, run: typeof spawnSync = spawnSync): string[] {
  const dirs = hookDirs(cwd, run)
  if (!('src' in dirs) || !isDir(dirs.src)) return []
  return hookNames(dirs.src).filter((name) => {
    try {
      return realpathSync(join(dirs.dst, name)) !== realpathSync(join(dirs.src, name))
    } catch {
      return true
    }
  })
}

export function main(cwd = HERE, run: typeof spawnSync = spawnSync): number {
  const dirs = hookDirs(cwd, run)
  if (!('src' in dirs)) {
    // 옛 셸은 set -e 로 git 의 종료 코드를 그대로 냈다
    process.stderr.write(dirs.stderr)
    return dirs.status
  }
  const { src, dst } = dirs
  if (!isDir(src)) {
    process.stderr.write(`githooks/ 가 없다: ${src}\n`)
    return 2
  }
  mkdirSync(dst, { recursive: true })
  for (const name of hookNames(src)) {
    const hook = join(src, name)
    rmSync(join(dst, name), { force: true })
    symlinkSync(hook, join(dst, name))
    process.stdout.write(`  걸었다: ${name}\n`)
  }
  return 0
}

// import.meta.main 은 Node 24.2 부터 있다. 24.0·24.1 에서 아무것도 하지 않고 0 으로 끝나지 않게 경로로도 본다
const isMain = isMainModule(import.meta.url, import.meta.main)
if (isMain) process.exitCode = main()
