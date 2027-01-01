#!/usr/bin/env node
// 요청한 경우에만 이 맥의 Data 볼륨을 읽는다. 삭제 명령이나 조사 목록 파일을 만들지 않는다.
// 종료 코드 0은 부분 누락을 포함한 보고 완료, 1은 루트 조사 실패, 2는 사용법 오류다.

import { lstatSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { isMain, write } from "./io.ts"
import { pyStrCompare } from "./kit/py.ts"

const LIMIT = 20
type Row = { path: string; bytes: number }

function rank(rows: Row[], row: Row) {
  const last = rows.at(-1)
  if (rows.length === LIMIT && last && row.bytes < last.bytes) return
  const index = rows.findIndex((r) => r.bytes < row.bytes || (r.bytes === row.bytes && pyStrCompare(row.path, r.path) < 0))
  if (index === -1) rows.push(row)
  else rows.splice(index, 0, row)
  if (rows.length > LIMIT) rows.pop()
}

const disk = {
  stat: (_path: string, relative: string) => lstatSync(relative, { bigint: true }),
  names: (_path: string, relative: string) => readdirSync(relative),
}

type Info = ReturnType<typeof disk.stat>

function checkDirectory(path: string, expected: Info) {
  const actual = lstatSync(path, { bigint: true })
  if (!actual.isDirectory() || actual.dev !== expected.dev || actual.ino !== expected.ino) throw Object.assign(new Error("조사 중 폴더가 바뀌었다"), { code: "폴더 변경" })
}

export function surveyData(input: string, report: (line: string) => void, fs = disk) {
  const files: Row[] = []
  const directories: Row[] = []
  const root = resolve(input)
  const volume = fs.stat(root, root)
  if (!volume.isDirectory()) throw new Error("Data 루트가 폴더가 아니다")

  function visit(path: string, relative: string, stat: Info, parentInfo?: Info): number | null {
    if (stat.dev !== volume.dev) {
      report(`다른 볼륨 제외  ${JSON.stringify(path)}`)
      return 0
    }
    const bytes = Number(stat.blocks) * 512
    if (stat.isFile()) rank(files, { path, bytes })
    if (!stat.isDirectory()) return bytes
    // Node는 디렉터리 fd 기준 lstat을 제공하지 않는다. 동기 순회 동안 작업 폴더를
    // 고정하고, 실제 진입한 폴더를 검증한 뒤 그 안의 한 단계 이름만 읽는다.
    const parent = process.cwd()
    const previousFiles = files.slice()
    const previousDirs = directories.slice()
    try {
      checkDirectory(relative, stat)
      let size: number | null
      try {
        process.chdir(relative)
        checkDirectory(".", stat)
        size = scan(path, stat, bytes)
      } finally {
        process.chdir(parent)
        // 복귀한 위치가 바뀌면 자식 이름으로 다시 조회하지 않는다.
        if (parentInfo) checkDirectory(".", parentInfo)
      }
      checkDirectory(relative, stat)
      return size
    } catch (error) {
      files.splice(0, files.length, ...previousFiles)
      directories.splice(0, directories.length, ...previousDirs)
      throw error
    }
  }

  function scan(path: string, stat: Info, bytes: number): number | null {
    let sum = bytes
    let complete = true
    for (const name of fs.names(path, ".")) {
      const child = join(path, name)
      let directory = false
      try {
        const info = fs.stat(child, name)
        directory = info.isDirectory()
        const size = visit(child, name, info, stat)
        if (size === null) complete = false
        else sum += size
      } catch (error) {
        if (directory) checkDirectory(".", stat)
        complete = false
        report(`크기 미확인  ${JSON.stringify(child)}  ${(error as NodeJS.ErrnoException).code ?? "읽기 실패"}`)
      }
    }
    if (!complete) {
      report(`크기 미확인  ${JSON.stringify(path)}  하위 항목 누락`)
      return null
    }
    if (path !== root) rank(directories, { path, bytes: sum })
    return sum
  }

  visit(root, root, volume)
  report("할당량은 예상치다. APFS 복제본의 공유 공간이 중복될 수 있다. 폴더와 그 안의 항목을 합산하지 않는다.")
  function show(label: string, rows: Row[]) {
    report(`## ${label} 상위 ${LIMIT}개 중 ${rows.length}개 표시`)
    for (const row of rows) report(`${row.bytes} B  ${JSON.stringify(row.path)}`)
  }
  show("일반 파일", files)
  show("폴더", directories)
  return { files, directories }
}

export function main(argv: string[]): number {
  if (argv.length) {
    write(1, "usage: survey_data.ts\n이 맥의 Data 볼륨에서 큰 파일과 폴더를 읽기 전용으로 조사한다.\n")
    return argv.length === 1 && ["-h", "--help"].includes(argv[0]) ? 0 : 2
  }
  try {
    surveyData("/System/Volumes/Data", (line) => write(1, line + "\n"))
    return 0
  } catch (error) {
    write(2, `Data 루트 조사 실패: ${(error as Error).message}\n`)
    return 1
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
