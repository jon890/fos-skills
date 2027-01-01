import { lstatSync } from "node:fs"
import { runText } from "../io.ts"

// macOS의 인자 제한에 환경 변수와 포인터가 들어갈 여유를 둔다.
const MAX_PATH_BYTES = 64 * 1024
const MAX_FILES = 128

function measure(paths: string[]): string | null {
  // macOS du는 C 로캘에서 한글을 ?로 바꾼다. LANG보다 우선하는 LC_ALL을 이 호출에만 지정한다.
  const env = { ...process.env, LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" }
  const result = runText(["du", "-sk", ...paths], { env, timeoutSec: 600, closeStdin: true })
  return result.failure || result.code !== 0 || result.stderr ? null : result.stdout
}

function bytes(kb: string): number | null {
  const value = Number(kb) * 1024
  return Number.isSafeInteger(value) ? value : null
}

// 경로에 줄바꿈이 있어도 한 항목만 넘겼으면 첫 수치를 쓸 수 있다.
function single(path: string): number | null {
  if (!/[\r\n]/.test(path)) return batch([path])?.get(path) ?? null
  const match = /^(\d+)\t/.exec(measure([path]) ?? "")
  return match ? bytes(match[1]) : null
}

function batch(paths: string[]): Map<string, number> | null {
  const output = measure(paths)
  if (!output) return null
  const remaining = new Set(paths)
  const sizes = new Map<string, number>()
  for (const line of output.replace(/\n$/, "").split("\n")) {
    const match = /^(\d+)\t([\s\S]+)$/.exec(line)
    if (!match || !remaining.delete(match[2])) return null
    const size = bytes(match[1])
    if (size === null) return null
    sizes.set(match[2], size)
  }
  return remaining.size ? null : sizes
}

export function trashSizes(paths: string[]): Map<string, number | null> {
  const sizes = new Map<string, number | null>()
  let group: string[] = []
  let length = 0
  function flush() {
    if (!group.length) return
    const measured = group.length > 1 ? batch(group) : null
    for (const path of group) sizes.set(path, measured?.get(path) ?? single(path))
    group = []
    length = 0
  }
  for (const path of paths) {
    try {
      const stat = lstatSync(path)
      // du는 같은 실행에서 이미 센 하드 링크를 생략한다.
      if (!stat.isFile() || stat.nlink !== 1 || /[\r\n]/.test(path)) {
        sizes.set(path, single(path))
        continue
      }
    } catch {
      sizes.set(path, null)
      continue
    }
    const cost = Buffer.byteLength(path) + 1
    if (group.length >= MAX_FILES || length + cost > MAX_PATH_BYTES) flush()
    group.push(path)
    length += cost
  }
  flush()
  return sizes
}
