#!/usr/bin/env node
// 하네스 감사 대상과 줄 수를 출력한다.
// Git 이 무시하는 경로는 제외한다. Orch 공통 지시서와 오버레이는 감사에 포함한다.
// UTF-8 이 아닌 대상은 표준 오류로 알린다. 종료 코드는 바꾸지 않는다.
// Git 무시 규칙을 확인할 수 없으면 경고하고 기존 방식으로 대상을 고른다.
//
// 사용법: node collect_targets.ts [repo-root] [--scope <저장소 안 경로>]
//
// 종료 코드:
//     0  대상 파일이 1 이상이다
//     2  저장소나 범위 경로가 없거나, 대상 파일이 0 이다.
//        범위에 Markdown 은 없고 스크립트만 있으면 그 수를 표준 오류로 알린다
// 1 은 내지 않는다. 판정은 출력의 대상 파일 수로 한다.

import { isUtf8 } from "node:buffer"
import { readdirSync, readFileSync } from "node:fs"
import { isMain, ljust, readTextReplace, rjust, spawn, write } from "./io.ts"
import { pyPathCompare, pySplitLines } from "../../../modules/kit/py.ts"
import { isDir, isRelativeTo, isSymlink, pjoin, pyPath, pyResolve, relativeTo, exists } from "./pylike.ts"
import { countScripts, iterTargets, resolveScope, takeScope, ValueError } from "./target_files.ts"

// plugins/*/skills 를 이름순으로 찾는다. pathlib 의 glob 처럼 숨은 폴더 이름도 `*` 에 든다
function pluginSkillRoots(root: string): string[] {
  const plugins = pjoin(root, "plugins")
  if (!isDir(plugins)) return []
  return readdirSync(plugins)
    .filter((name) => isDir(pjoin(plugins, name)))
    .map((name) => pjoin(plugins, name, "skills"))
    .filter((path) => exists(path))
    .sort(pyPathCompare)
}

// 스킬 루트 바로 밑에서 SKILL.md 도 없고 git 추적 파일도 없는 디렉터리를 찾는다.
// `__pycache__` 와 `.omc` 만 남은 옛 스킬 폴더가 여기 해당한다. git 저장소가 아니거나 git 이 없으면 비운다.
// `--scope` 가 스킬 하나를 가리키면 그 스킬만 본다
function straySkillDirs(root: string, scope: string | null): string[] {
  const roots = [pjoin(root, "skills"), ...pluginSkillRoots(root)]
  const found: string[] = []
  for (const skillRoot of roots) {
    if (!isDir(skillRoot)) continue
    if (scope !== null && !(isRelativeTo(scope, skillRoot) || isRelativeTo(skillRoot, scope))) continue
    const directories = readdirSync(skillRoot)
      .map((name) => pjoin(skillRoot, name))
      .filter((d) => isDir(d) && !isSymlink(d))
      .sort(pyPathCompare)
    for (const directory of directories) {
      if (scope !== null && isRelativeTo(scope, skillRoot) && scope !== skillRoot) {
        if (!(isRelativeTo(scope, directory) || isRelativeTo(directory, scope))) continue
      }
      if (exists(pjoin(directory, "SKILL.md"))) continue
      const done = spawn("git", ["-C", root, "ls-files", "--", relativeTo(directory, root)], { encoding: "utf8" })
      if (done.error) {
        if ((done.error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw done.error
      }
      if (done.status === 0 && done.stdout.trim() === "") found.push(directory)
    }
  }
  return found
}

export function main(argv: string[]): number {
  let rest: string[]
  let scopeArg: string | null
  try {
    ;[rest, scopeArg] = takeScope(argv)
  } catch (error) {
    if (!(error instanceof ValueError)) throw error
    write(2, `${error.message}\n`)
    return 2
  }
  const root = pyResolve(pyPath(rest.length ? rest[0] : "."))
  if (!isDir(root)) {
    write(2, `대상 저장소를 찾을 수 없다: ${root}\n`)
    return 2
  }
  let scope: string | null
  try {
    scope = resolveScope(root, scopeArg)
  } catch (error) {
    if (!(error instanceof ValueError)) throw error
    write(2, `${error.message}\n`)
    return 2
  }

  for (const directory of straySkillDirs(root, scope)) {
    write(2, `경고: git 이 추적하지 않는 스킬 폴더가 있다 (SKILL.md 없음): ${relativeTo(directory, root)}\n`)
  }

  let count = 0
  let lines = 0
  let external = 0
  let out = scope === null ? "감사 대상\n" : `감사 대상 (범위: ${relativeTo(scope, root)})\n`
  for (const path of iterTargets(root, false, scope)) {
    const relative = relativeTo(path, root)
    const resolved = pyResolve(path)
    if (!isRelativeTo(resolved, root)) {
      out += `  ${relative}  (외부 symlink, 대상 아님)\n`
      external += 1
      continue
    }
    // 뒤의 검사는 깨진 글자를 바꿔 읽고 0건으로 끝난다. 대상을 모으는 여기서 한 번 알린다
    if (!isUtf8(readFileSync(path))) write(2, `경고: UTF-8 이 아니어서 제대로 읽지 못한다. 발견 0건을 통과로 보지 않는다: ${relative}\n`)
    const size = pySplitLines(readTextReplace(path)).length
    out += `  ${ljust(relative, 60)} ${rjust(String(size), 5)}\n`
    count += 1
    lines += size
  }

  out += `\n합계: ${count}개 파일, ${lines}줄\n`
  if (external) out += `외부 symlink: ${external}개\n`
  write(1, out)
  if (count === 0) {
    const scripts = scope !== null ? countScripts(scope) : 0
    if (scripts) {
      write(2, `Markdown 대상은 없고 스크립트 ${scripts}개가 있다.\n`)
      write(2, "저장소 루트는 맞다. 스크립트마다 부르는 곳을 찾고, 머리 주석의 전제를 재현하고, 테스트를 돌린다. 부르는 곳이 없으면 지우기 전에 묻는다.\n")
    } else {
      write(2, "대상 파일을 찾지 못했다. 저장소 루트를 확인한다.\n")
    }
    return 2
  }
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
