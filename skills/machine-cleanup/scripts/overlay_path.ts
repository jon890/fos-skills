#!/usr/bin/env node
// 읽을 개인 오버레이 파일을 고른다. 읽기 전용이다.
//
// 사용법:
//   overlay_path.ts
//
// HOME 아래 ~/.claude/overlays/machine-cleanup.md 가 읽을 수 있는 파일이면 그 절대경로를 한 줄 낸다.
// 그 자리에 무언가 있는데 읽을 수 있는 파일이 아니면(깨진 링크 고리 ELOOP, 권한 EACCES, 폴더 등) 종료 코드 3 과 그 경로, 원인을 표준 오류에 낸다.
// 그 자리에 아무것도 없는데(ENOENT, ENOTDIR) 옛 자리(LEGACY)에 무언가 있으면 읽지 않고 종료 코드 3 과 옮기는 명령을 낸다.
// 어느 경우든 기본값으로 넘어가면 오버레이가 빼라고 한 항목이 승인 묶음에 들어갈 수 있어 멈춘다.
//
// 종료 코드: 0 찾음, 1 없음(코어 기본값으로 진행), 2 사용법 오류, 3 오버레이 자리를 확인하지 못함(정리 후보를 만들기 전에 멈춘다).

import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs"
import { isMain, write } from "./io.ts"

const USAGE = "usage: overlay_path.ts [-h]\n"
const HELP = `${USAGE}
읽을 개인 오버레이 파일 ~/.claude/overlays/machine-cleanup.md 의 경로를 낸다.

options:
  -h, --help  show this help message and exit
`

export const CURRENT = ".claude/overlays/machine-cleanup.md"
// 더는 읽지 않는 옛 자리. 여기에 파일이 남아 있으면 옮기라고 알리고 멈춘다
export const LEGACY = [".claude/overlays/mac-cleanup.md", ".claude/mac-cleanup-overlay.md"]

export type Found = { path: string } | { path: string; error: string } | { path: string; moveTo: string }

// 그 자리의 상태. 'absent' 는 아무것도 없다는 뜻이고, 그 밖의 문자열은 확인하지 못한 원인이다
function probe(path: string): "file" | "absent" | string {
  try {
    if (!statSync(path).isFile()) return "파일이 아니다"
    accessSync(path, constants.R_OK)
    return "file"
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return "absent"
    return code ?? String(error)
  }
}

// 오버레이 경로, 확인하지 못한 자리와 원인, 또는 옮겨야 할 옛 자리. 어디에도 없으면 null
export function findOverlay(home: string): Found | null {
  const path = join(home, CURRENT)
  const state = probe(path)
  if (state === "file") return { path }
  if (state !== "absent") return { path, error: state }
  for (const rel of LEGACY) {
    const old = join(home, rel)
    if (probe(old) !== "absent") return { path: old, moveTo: path }
  }
  return null
}

// 옛 자리를 만났을 때 사용자에게 보일 안내.
// 옛 자리가 링크면 mv 가 상대 링크의 대상을 바꾸므로, 원래 대상을 절대경로로 가리키는 새 링크를 만들고 옛 링크를 지운다
export function moveHint(found: { path: string; moveTo: string }): string {
  const mkdir = `mkdir -p "${dirname(found.moveTo)}"`
  let move = `mv "${found.path}" "${found.moveTo}"`
  try {
    if (lstatSync(found.path).isSymbolicLink()) move = `ln -s "${realpathSync(found.path)}" "${found.moveTo}" && rm "${found.path}"`
  } catch {
    // 대상을 풀지 못하는 링크는 mv 안내로 둔다
  }
  return `옛 자리의 오버레이는 더 읽지 않는다: ${found.path}. 옮긴 뒤 다시 돌린다: ${mkdir} && ${move}`
}

export function main(argv: string[]): number {
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) {
    write(1, HELP)
    return 0
  }
  if (argv.length) {
    write(2, `${USAGE}overlay_path.ts: error: unrecognized arguments: ${argv.join(" ")}\n`)
    return 2
  }
  const home = process.env.HOME || homedir()
  const found = findOverlay(home)
  if (!found) return 1
  if ("error" in found) {
    write(2, `오버레이 자리를 확인하지 못했다: ${found.path} (${found.error}). 고친 뒤 다시 돌린다\n`)
    return 3
  }
  if ("moveTo" in found) {
    write(2, `${moveHint(found)}\n`)
    return 3
  }
  write(1, `${found.path}\n`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
