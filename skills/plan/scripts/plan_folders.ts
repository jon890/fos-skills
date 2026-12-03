#!/usr/bin/env node
// 이 브랜치가 기준 브랜치에 없는 계획 폴더를 더했는지 PR 을 만들기 전에 알린다.
//
// orch 의 머지 전 검사는 PR 이 더한 계획 폴더를 막는다(skills/orch/scripts/core/merge-readiness.ts 의 plan 조건).
// 계획 폴더를 찾는 규칙은 이 파일의 planFolderCandidates 하나이고, 머지 전 검사(skills/orch/scripts/lib/merge-readiness.ts)도 이 함수를 쓴다.
// 그래서 이 검사가 0 으로 끝나면 머지 전 검사도 같은 이유로 막지 않는다. 계획을 둘 자리와 지우는 때는 references/plan-lifecycle.md 가 소유한다.
//
// 사용법:
//   node plan_folders.ts --base <기준 브랜치> [--repo <저장소>] [--no-fetch]
//
//   --base      기준 브랜치. 앞의 `origin/` 은 뗀다. origin/<기준 브랜치> 와 HEAD 의 merge-base 부터 HEAD 까지 더한 파일을 본다
//   --repo      저장소 안의 경로. 기본은 현재 디렉터리
//   --no-fetch  origin/<기준 브랜치> 를 받지 않고 로컬 ref 를 그대로 쓴다
//
// 계획 폴더: 레포 설정의 `tasks 경로`(없으면 `tasks`) 바로 아래 폴더와, `docs 경로`(없으면 `docs`)의 `features/…/tasks/<계획>` 폴더다.
//   features 아래는 깊이와 상관없이 첫 `tasks` 폴더 바로 아래를 계획 폴더로 본다(`features/<영역>/<기능>/tasks/<계획>` 도 찾는다).
//   `tasks 경로` 값의 `<영역>` 같은 꺾쇠 칸은 경로 한 칸 아무 이름에나 맞는다.
//   그 폴더 안에 더한 파일이 있고, 기준 브랜치에 그 폴더가 없으면 알린다. 모노레포는 하위 프로젝트마다 그 레포 설정을 읽는다.
//   레포 설정은 머지 전 검사처럼 주 체크아웃에서 읽는다. 워크트리에서 불러도 비교는 그 워크트리의 HEAD 로 한다.
//
// 출력: 남은 계획 폴더마다 `<폴더>: 계획 폴더는 PR 에 넣지 않는다` 한 줄. 없으면 `계획 폴더 없음`
//
// 종료 코드:
//   0  기준 브랜치에 없는 계획 폴더가 없다
//   1  있다. 계획을 PR 본문으로 옮기고 그 폴더를 지운 뒤 다시 돌린다
//   2  사용법 오류, 또는 git 이 실패했다

import { dirname, posix } from 'node:path'
import { parseArgs } from 'node:util'
import { capture, isMain, write } from './io.ts'
import { repoRoot, subprojects } from './overlay_paths.ts'
import { codes, lookup } from './overlay_values.ts'

// 더한 파일 경로(저장소 루트 기준)가 든 계획 폴더. 정렬하고 겹치지 않는다. 기준 브랜치에 있는지는 부르는 쪽이 본다
export function planFolderCandidates(root: string, added: readonly string[]): string[] {
  if (added.length === 0) return []
  const subs = new Set(subprojects(root))
  const layouts = new Map<string | null, { tasks: string[][]; features: string[] }>()
  const paths = (name: string, sub: string | null, fallback: string): string[] => {
    const [value] = lookup(root, ['plan'], name, sub)
    // `<영역>` 같은 꺾쇠 칸이 든 값도 받는다. 칸은 아래 matchPrefix 에서 아무 이름 한 칸에 맞는다
    const configured = value ? codes(value).filter((dir) => /^(?:[\w.-]|<[^<>/]+>|\/)+$/.test(dir)) : []
    return (configured.length > 0 ? configured : [fallback]).map((dir) => posix.normalize(dir).replace(/\/+$/, ''))
  }
  const found = new Set<string>()
  for (const file of added) {
    const first = file.split('/')[0]
    const sub = subs.has(first) ? first : null
    let layout = layouts.get(sub)
    if (!layout) {
      layout = {
        tasks: paths('tasks 경로', sub, 'tasks').map((dir) => dir.split('/')),
        features: paths('docs 경로', sub, 'docs').map((dir) => `${dir}/features`),
      }
      layouts.set(sub, layout)
    }
    const segments = file.split('/')
    for (const pattern of layout.tasks) {
      const prefix = matchPrefix(pattern, segments)
      // tasks 경로 바로 아래 폴더 안의 파일만 계획 폴더로 묶는다
      if (prefix && segments.length > pattern.length + 1) found.add([...prefix, segments[pattern.length]].join('/'))
    }
    const features = layout.features.find((dir) => file.startsWith(`${dir}/`))
    if (features) {
      const parts = file.slice(features.length + 1).split('/')
      // 기능 경로가 한 칸 이상이고 그 아래 첫 tasks 폴더의 하위 폴더 안에 파일이 있어야 한다
      const at = parts.indexOf('tasks', 1)
      if (at > 0 && parts.length > at + 2) found.add([features, ...parts.slice(0, at + 2)].join('/'))
    }
  }
  return [...found].sort()
}

// 패턴의 각 칸이 경로 앞부분과 맞으면 맞은 경로 칸을 낸다. 꺾쇠 칸은 아무 이름 한 칸에 맞는다
function matchPrefix(pattern: readonly string[], segments: readonly string[]): string[] | null {
  if (segments.length < pattern.length) return null
  for (let i = 0; i < pattern.length; i++) {
    const want = pattern[i]
    if (!/^<[^<>]+>$/.test(want) && want !== segments[i]) return null
  }
  return segments.slice(0, pattern.length)
}

const USAGE = 'usage: plan_folders.ts --base <기준 브랜치> [--repo <저장소>] [--no-fetch]\n'

export function main(argv: string[]): number {
  let values: { base?: string; repo?: string; 'no-fetch'?: boolean }
  try {
    ;({ values } = parseArgs({ args: argv, options: { base: { type: 'string' }, repo: { type: 'string' }, 'no-fetch': { type: 'boolean' } }, strict: true }))
  } catch (error) {
    write(2, `${USAGE}plan_folders: ${(error as Error).message}\n`)
    return 2
  }
  const base = (values.base ?? '').replace(/^origin\//, '')
  if (!base) {
    write(2, `${USAGE}plan_folders: --base 가 필요하다\n`)
    return 2
  }
  let root: string
  try {
    root = repoRoot(values.repo ?? process.cwd())
  } catch (error) {
    write(2, `plan_folders: 저장소를 찾지 못했다: ${(error as Error).message}\n`)
    return 2
  }
  const git = (args: string[]) => capture(['git', '-C', root, ...args])
  const ref = `refs/remotes/origin/${base}`
  if (!values['no-fetch'] && git(['fetch', '-q', 'origin', `+refs/heads/${base}:${ref}`]).code !== 0) {
    write(2, `plan_folders: origin/${base} 를 받지 못했다\n`)
    return 2
  }
  const diff = git(['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${ref}...HEAD`])
  if (diff.code !== 0) {
    write(2, `plan_folders: origin/${base} 와 HEAD 를 비교하지 못했다\n`)
    return 2
  }
  // 레포 설정은 머지 전 검사처럼 주 체크아웃에서 읽는다. 추적하지 않는 오버레이가 주 체크아웃에만 있을 수 있다
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const main = common.code === 0 && /\/\.git\n?$/.test(common.stdout) ? dirname(common.stdout.trim()) : root
  const candidates = planFolderCandidates(main, diff.stdout.split('\0').filter(Boolean))
  const listed = candidates.length === 0 ? null : git(['--literal-pathspecs', 'ls-tree', '-z', '-d', '--full-tree', '--name-only', ref, '--', ...candidates])
  if (listed && listed.code !== 0) {
    write(2, `plan_folders: origin/${base} 의 계획 폴더를 읽지 못했다\n`)
    return 2
  }
  const existing = new Set(listed ? listed.stdout.split('\0') : [])
  const left = candidates.filter((dir) => !existing.has(dir))
  if (left.length === 0) {
    write(1, '계획 폴더 없음\n')
    return 0
  }
  for (const dir of left) write(1, `${dir}: 계획 폴더는 PR 에 넣지 않는다\n`)
  return 1
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
