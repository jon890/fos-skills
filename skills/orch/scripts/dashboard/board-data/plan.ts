import { constants, lstatSync, readdirSync, type BigIntStats } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { join, sep } from "node:path"
import { orchDir } from "../../lib/paths.ts"

export class Denied extends Error {}

// 중간 폴더의 링크도 따라가지 않는다.
export function checked(root: string, file: string, directory = false) {
  if (!file.startsWith(root + sep)) throw new Denied()
  let current = root
  for (const part of file.slice(root.length + 1).split(sep)) {
    if (!part || part === "." || part === "..") throw new Denied()
    current = join(current, part)
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false })
    if (!stat) return null
    if (current !== file || directory ? !stat.isDirectory() : !stat.isFile()) throw new Denied()
    if (current === file) return stat
  }
  throw new Denied()
}

const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ")

function dateOf(name: string, modified: Date) {
  const full = /^issue-plan-(\d{4})-?(\d\d)-?(\d\d)\.html$/.exec(name)
  const short = /^issue-plan-([a-z]{3})(\d{1,2})\.html$/i.exec(name)
  if (!full && !short) return null
  const month = full ? Number(full[2]) - 1 : months.indexOf(short![1].toLowerCase())
  const day = Number(full ? full[3] : short![2])
  // 연도가 없으면 파일을 쓴 시점에 가장 가까운 해를 쓴다.
  const year = full ? Number(full[1]) : modified.getFullYear() + Math.round((modified.getMonth() - month) / 12)
  const date = new Date(year, month, day)
  return date.getMonth() === month && date.getDate() === day ? date.getTime() : null
}

function identity(file: string, s: BigIntStats) {
  return { file, dev: s.dev, ino: s.ino, ctime: s.ctimeNs, mtime: s.mtimeNs, size: s.size }
}

export type PlanFile = ReturnType<typeof identity>

export function latestPlan(root: string) {
  const dir = join(orchDir(root), "previews")
  if (!checked(root, dir, true)) return null
  let latest: PlanFile | null = null
  let best = -Infinity
  for (const name of readdirSync(dir).sort()) {
    if (!/^issue-plan-.*\.html$/.test(name)) continue
    const file = join(dir, name)
    const stat = checked(root, file)
    if (!stat) throw new Denied()
    const date = dateOf(name, stat.mtime)
    if (date === null || date < best) continue
    best = date
    latest = identity(file, stat)
  }
  return latest
}

// 파일명은 서버가 보관한 값만 받는다. 열기 전후와 읽은 뒤에도 같은 일반 파일이어야 한다.
export async function readPlan(root: string, plan: PlanFile) {
  const matches = (s: BigIntStats) => s.isFile() && s.dev === plan.dev && s.ino === plan.ino && s.ctimeNs === plan.ctime && s.mtimeNs === plan.mtime && s.size === plan.size
  const verify = async () => {
    if ((await realpath(root)) !== root || !plan.file.startsWith(root + sep) || (await realpath(plan.file)) !== plan.file) throw new Denied()
  }
  await verify()
  const handle = await open(plan.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!matches(await handle.stat({ bigint: true }))) throw new Denied()
    const bytes = await handle.readFile()
    await verify()
    if (!matches(await handle.stat({ bigint: true }))) throw new Denied()
    return bytes
  } finally {
    await handle.close()
  }
}
