#!/usr/bin/env node
// 계획 폴더를 다른 이름의 폴더로 복사하거나 옮기고 index.json 의 name 을 새 폴더 이름으로 맞춘다.
//
// verify_task 는 index.json 의 name 이 폴더 이름과 다르면 위반으로 막는다.
// 저장소 밖 데이터 폴더에 넘겨받은 계획을 기능 폴더의 tasks 아래 다른 이름으로 복사하면
// name 이 옛 이름으로 남아 구현 worker 가 손으로 고치는 커밋을 따로 만들었다. 복사와 이름 맞추기를 한 번에 한다.
// 계획을 두는 자리는 references/plan-lifecycle.md 가 소유한다.
//
// 사용법:
//   node plan_copy.ts <원본 계획 폴더> <새 계획 폴더> [--move]
//   node plan_copy.ts --rename <계획 폴더>
//
//   <원본 계획 폴더>  index.json 이 든 폴더
//   <새 계획 폴더>    아직 없는 폴더. 마지막 마디가 새 계획 이름이다. 상위 폴더는 없으면 만든다
//   --move            복사한 뒤 원본 폴더를 지운다
//   --rename          폴더를 옮기지 않고 그 폴더의 index.json name 만 폴더 이름으로 고친다(이미 옮긴 계획)
//
// index.json 은 2칸 들여쓰기로 다시 쓴다(templates/index.json 과 같은 꼴). name 말고 다른 값은 바꾸지 않는다.
//
// 복사는 새 폴더와 같은 상위 폴더에 만든 임시 폴더(`.plan-copy-`)에 하고, 다 만든 뒤 새 이름으로 바꾼다.
// 도중에 강제로 꺼져도 새 이름의 폴더는 없거나 완성된 것이다. 그때 남은 임시 폴더는 다른 실행의 것일 수 있어 지우지 않는다.
//
// 출력: `<새 계획 폴더>: name <옛 이름> -> <새 이름>` 한 줄. 이미 같으면 `<폴더>: name <이름> 그대로`
//
// 종료 코드:
//   0  복사하거나 옮겼고 name 을 맞췄다
//   1  원본에 index.json 이 없거나 읽지 못했다, 새 폴더가 이미 있다
//   2  사용법 오류

import { randomBytes } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { parseArgs } from "node:util"
import { isMain, write } from "./io.ts"

export class PlanCopyError extends Error {}

function readIndex(path: string): Record<string, unknown> {
  if (!existsSync(path)) throw new PlanCopyError(`${path}: index.json 이 없다`)
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new PlanCopyError(`${path}: index.json 을 읽지 못했다: ${(error as Error).message}`)
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new PlanCopyError(`${path}: index.json 이 객체가 아니다`)
  return data as Record<string, unknown>
}

// 계획 폴더의 index.json name 을 after(기본은 폴더 이름)로 맞춘다. 옛 name 을 돌려준다
export function alignPlanName(folder: string, after = basename(resolve(folder))): { before: unknown; after: string } {
  const path = join(folder, "index.json")
  const record = readIndex(path)
  const before = record.name
  if (before !== after) {
    record.name = after
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`)
  }
  return { before, after }
}

// 아직 없는 경로의 실제 경로. 있는 상위 폴더까지 링크를 풀고 나머지를 붙인다
function realTarget(path: string): string {
  return existsSync(path) ? realpathSync(path) : join(realTarget(dirname(path)), basename(path))
}

// from 의 내용을 이미 만든 폴더 to 에 복사한다. 링크인 폴더 안으로는 들어가지 않고 원본에는 쓰지 않는다.
// cpSync 를 쓰지 않는 이유: 상대 링크를 원본의 절대 경로로 바꿔 --move 뒤에 끊기고, 서로를 가리키는 링크가 있으면 프로세스가 죽는다
function copyFolder(from: string, to: string, plan = from): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const dest = join(to, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(dest)
      copyFolder(source, dest, plan)
    } else if (entry.isFile() || source === join(plan, "index.json")) {
      // index.json 은 링크여도 내용을 복사한다. 링크로 두면 name 을 맞출 때 링크가 가리키는 파일이 바뀐다
      copyFileSync(source, dest)
    } else if (entry.isSymbolicLink()) {
      const target = readlinkSync(source)
      const real = resolve(from, target)
      // 계획 폴더나 그 안을 가리키는 상대 링크는 새 폴더에서도 같은 자리를 가리키게 상대 경로로 둔다.
      // 밖을 가리키는 상대 링크는 자리가 바뀌면 틀려 절대 경로로 둔다
      const inner = !isAbsolute(target) && (real === plan || real.startsWith(plan + sep))
      symlinkSync(inner ? relative(from, real) || "." : real, dest)
    }
  }
}

// 원본 계획을 새 폴더로 복사하고(move 면 옮기고) name 을 맞춘다
export function copyPlan(source: string, dest: string, move = false): { before: unknown; after: string } {
  if (!existsSync(join(source, "index.json"))) throw new PlanCopyError(`${source}: 계획 폴더가 아니다(index.json 이 없다)`)
  if (existsSync(dest)) throw new PlanCopyError(`${dest}: 이미 있다. 다른 이름을 주거나 --rename 으로 그 폴더의 name 만 고친다`)
  // 복사하기 전에 읽어 본다. 복사한 뒤 실패하면 새 폴더가 남아 고친 뒤 다시 돌릴 수 없다
  readIndex(join(source, "index.json"))
  const from = realpathSync(source)
  const to = realTarget(resolve(dest))
  if (to.startsWith(from + sep)) throw new PlanCopyError(`${dest}: 새 폴더를 원본 안에 둘 수 없다`)
  mkdirSync(dirname(to), { recursive: true })
  // 임시 이름의 길이를 새 이름에 맞춘다. 더 짧으면 복사는 되고 이름을 바꾼 뒤 경로 길이 한도를 넘는 파일이 생긴다
  const temp = join(dirname(to), `${".plan-copy-".padEnd(Buffer.byteLength(basename(to)) - 8, "-")}${randomBytes(4).toString("hex")}`)
  // 원본이 심볼릭 링크면 링크가 아니라 실제 폴더를 복사한다. 링크를 복사하면 name 을 맞출 때 원본이 바뀐다
  mkdirSync(temp)
  let result
  try {
    copyFolder(from, temp)
    result = alignPlanName(temp, basename(to))
    // 빈 폴더 위로는 renameSync 가 말없이 덮는다. 복사하는 사이 생긴 폴더를 덮지 않게 다시 본다
    if (existsSync(to)) throw new PlanCopyError(`${dest}: 복사하는 사이에 생겼다. 다른 이름을 준다`)
    renameSync(temp, to)
  } catch (error) {
    // 방금 만든 임시 폴더만 치운다
    rmSync(temp, { recursive: true, force: true })
    throw error
  }
  if (move) rmSync(source, { recursive: true, force: true })
  return result
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { move: { type: "boolean" }, rename: { type: "boolean" }, help: { type: "boolean", short: "h" } } })
  } catch (error) {
    write(2, `plan_copy: error: ${(error as Error).message}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const usage = "usage: plan_copy.ts <원본 계획 폴더> <새 계획 폴더> [--move] | plan_copy.ts --rename <계획 폴더>\n"
  if (values.help) {
    write(1, usage)
    return 0
  }
  const wanted = values.rename ? 1 : 2
  if (positionals.length !== wanted || (values.rename && values.move)) {
    write(2, `plan_copy: error: 인자가 맞지 않는다\n${usage}`)
    return 2
  }
  try {
    const folder = values.rename ? positionals[0] : positionals[1]
    const { before, after } = values.rename ? alignPlanName(folder) : copyPlan(positionals[0], positionals[1], values.move)
    write(1, before === after ? `${folder}: name ${after} 그대로\n` : `${folder}: name ${JSON.stringify(before)} -> ${after}\n`)
    return 0
  } catch (error) {
    if (!(error instanceof PlanCopyError)) throw error
    write(2, `plan_copy: ${error.message}\n`)
    return 1
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exit(main(process.argv.slice(2)))
