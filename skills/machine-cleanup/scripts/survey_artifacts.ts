#!/usr/bin/env node
// 고른 프로젝트에서 다시 만들 수 있는 산출물 폴더(node_modules, build, .gradle, .next)를 찾는다. 읽기 전용이다.
//
// 사용법: survey_artifacts.ts [--json-out FILE] PROJECT...
//
// 이름만 같은 소스 패키지(`src/.../build`)와 git 내부(`.git/refs/heads/build`)를 지우지 않도록 아래를 모두 만족한 폴더만 후보로 낸다.
//   1. `.git` 안이 아니다. `.git` 으로는 내려가지 않는다
//   2. 심볼릭 링크가 아니고, 그 안에 `.git` 이 바로 있는 다른 저장소가 아니다
//   3. `git check-ignore` 가 무시하는 폴더라고 답한다. git 저장소가 아니거나 답을 읽지 못하면 후보에서 뺀다
//   4. git 이 추적하는 파일이 그 안에 없다
// 이름은 맞지만 뺀 폴더는 이유와 함께 보인다. 후보로 고른 폴더 안으로는 더 내려가지 않는다.
// --json-out 은 후보를 `delete_artifacts.ts` 입력 형식으로 쓴다: {items: [{path, project, size_bytes, dev, ino, birthtime_ns}]}
//
// 종료 코드: 0 조사 완료, 1 읽지 못한 폴더가 있음, 2 입력 오류.

import { readdirSync, writeFileSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { gitRun, isMain, rjust, write } from "./io.ts"
import { pyStrCompare } from "./kit/py.ts"
import { basename, dirname, dumpJson, exists, expanduser, isDir, isSymlink, osErrorMessage, osJoin, pyResolve } from "./pylike.ts"
import { duKb, entryId, humanKb } from "./survey_system.ts"

const USAGE = `usage: survey_artifacts.ts [-h] [--json-out FILE] project [project ...]
`

const HELP = `${USAGE}
고른 프로젝트에서 git 이 무시하는 산출물 폴더를 찾는다. 읽기 전용이다.

positional arguments:
  project

options:
  -h, --help       show this help message and exit
  --json-out FILE  delete_artifacts.ts 입력을 쓴다
`

const ENTRY: Entry = {
  prog: "survey_artifacts.ts",
  usage: USAGE,
  help: HELP,
  spec: { options: [{ name: "json-out", value: true }], positionals: [{ name: "projects", nargs: "*" }] },
}

export const ARTIFACT_NAMES = new Set(["node_modules", "build", ".gradle", ".next"])

export type Artifact = { path: string; project: string; size_bytes: number | null; dev: string; ino: string; birthtime_ns: string }

// 산출물 폴더로 지워도 되는지 본다. 되면 null, 아니면 이유 문장이다. 지우는 쪽도 직전에 같은 판정을 다시 한다
export function artifactProblem(path: string): string | null {
  if (!ARTIFACT_NAMES.has(basename(path))) return "산출물 폴더 이름이 아니다"
  if (path.split("/").includes(".git")) return ".git 안이다"
  if (isSymlink(path) || !isDir(path)) return "실제 폴더가 아니거나 이미 없다"
  if (exists(osJoin(path, ".git"))) return "다른 git 저장소다"
  // 폴더가 든 곳에서 부르면 하위 저장소나 submodule 도 그 저장소의 규칙으로 본다
  const parent = dirname(path)
  const ignored = gitRun(parent, ["check-ignore", "-q", `${path}/`])
  if (ignored.code === 1) return "git 이 무시하지 않는다"
  if (ignored.code !== 0) return "git 이 무시하는지 확인하지 못함"
  const tracked = gitRun(parent, ["ls-files", "-z", "--", path])
  if (tracked.code !== 0) return "git 이 추적하는 파일이 있는지 확인하지 못함"
  return tracked.stdout ? "git 이 추적하는 파일이 있다" : null
}

type Found = { items: string[]; skipped: [string, string][]; unreadable: string[] }

export function findArtifacts(project: string): Found {
  const found: Found = { items: [], skipped: [], unreadable: [] }
  const visit = (dir: string) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      found.unreadable.push(dir)
      return
    }
    for (const entry of entries.sort((a, b) => pyStrCompare(a.name, b.name))) {
      if (!entry.isDirectory() || entry.name === ".git") continue
      const path = osJoin(dir, entry.name)
      if (ARTIFACT_NAMES.has(entry.name)) {
        const why = artifactProblem(path)
        if (why === null) {
          found.items.push(path)
          continue
        }
        found.skipped.push([path, why])
      }
      visit(path)
    }
  }
  visit(project)
  return found
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const projects = [...new Set(((args.positionals.projects as string[] | undefined) ?? []).map((p) => pyResolve(expanduser(p))))]
  const bad = projects.find((p) => !isDir(p) || p.split("/").includes(".git"))
  if (projects.length === 0 || bad !== undefined) {
    write(2, bad === undefined ? "입력 오류: 프로젝트 경로가 하나 이상 필요하다\n" : `입력 오류: 프로젝트 폴더가 아니다: ${bad}\n`)
    return 2
  }
  const items: Artifact[] = []
  let unreadable = 0
  for (const project of projects) {
    write(1, `## ${project}\n`)
    const found = findArtifacts(project)
    for (const path of found.items) {
      const id = entryId(path)
      if (id === null) continue
      const kb = duKb(["-s", path])[0]?.[0]
      items.push({ path, project, size_bytes: kb === undefined ? null : kb * 1024, dev: id.dev, ino: id.ino, birthtime_ns: id.birthtime_ns })
      write(1, `[후보] ${rjust(kb === undefined ? "?" : humanKb(kb), 6)}  ${path}\n`)
    }
    for (const [path, why] of found.skipped) write(1, `[제외] ${path}  ${why}\n`)
    for (const path of found.unreadable) write(1, `[읽지 못함] ${path}\n`)
    unreadable += found.unreadable.length
  }
  write(1, `\n후보 ${items.length}개, 합계 ${humanKb(items.reduce((sum, i) => sum + (i.size_bytes ?? 0), 0) / 1024)}\n`)
  const jsonOut = args.options["json-out"] as string | undefined
  if (jsonOut) {
    try {
      writeFileSync(jsonOut, `${dumpJson({ items })}\n`)
    } catch (error) {
      write(2, `--json-out 을 쓸 수 없다: ${osErrorMessage(error, jsonOut)}\n`)
      return 2
    }
  }
  return unreadable ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
