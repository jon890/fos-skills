// 없어진 대기 상태를 휴지통으로 옮긴다. 읽지 않은 루프 알림은 성공적으로 전송한 뒤에만 옮긴다.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { readState, writeState, type StateSection } from "../lib/state-layout.ts"
import { readLoop, registeredRuns } from "../lib/coordinator/loop.ts"
import { queueDigest } from "../lib/coordinator/notice-digest.ts"

export function migrateLegacyNotices(repo: string, trash: string, apply: boolean, log: (line: string) => void): void {
  if (!readState(repo, (state) => state.exists)) return
  // 알림 옮기기까지 모두 로컬 파일 작업이라 한 구간에서 한다
  if (apply) writeState(repo, (state) => migrate(state, repo, trash, true, log))
  else readState(repo, (state) => migrate(state, repo, trash, false, log))
}

function migrate(state: StateSection, repo: string, trash: string, apply: boolean, log: (line: string) => void): void {
  // 옮기지 못하면 남긴 이유를 내고 false 다. 다른 정리는 계속한다
  const move = (file: string): boolean => {
    if (!existsSync(file)) return true
    log(`LEGACY-STATE ${file}`)
    if (!apply) return true
    const target = join(trash, `${basename(file)}.${Date.now()}.${process.pid}`)
    try {
      mkdirSync(trash, { recursive: true })
      try {
        renameSync(file, target)
      } catch (e) {
        // 휴지통이 다른 볼륨이면 rename 이 실패하므로 복사한 뒤 지운다
        if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
        cpSync(file, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
        rmSync(file, { recursive: true })
      }
      return true
    } catch (e) {
      log(`LEGACY-STATE-KEEP ${file}: ${String(e)}`)
      return false
    }
  }
  const dir = state.at("loop-events")
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => n.endsWith(".jsonl"))
        .map((n) => join(dir, n))
    : []
  const single = state.at("loop-events.jsonl")
  if (existsSync(single)) files.push(single)
  for (const file of files) {
    const cursor = file.replace(/\.jsonl$/, ".cursor")
    let at = 0
    if (existsSync(cursor)) {
      const raw = readFileSync(cursor, "utf8").trim()
      if (/^\d+$/.test(raw)) at = Number(raw)
    }
    let rows: { seq: number; kind: string; text: string }[]
    try {
      rows = readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.seq > at)
    } catch (e) {
      log(`LEGACY-STATE-KEEP ${file}: ${String(e)}`)
      continue
    }
    if (rows.length) {
      const entries = registeredRuns(repo)
      const key = basename(file, ".jsonl")
      const old = readLoop(repo)
      const known = [...new Set([...entries.map((entry) => entry.run), ...(old?.runs ?? []), ...(old?.run ? [old.run] : [])])]
      // 단일 옛 파일은 앞 loop.json 의 Run 에만 속한다. 변환한 파일명에서 실제 Run 을 추측하지 않는다.
      const matches = known.filter((run) => run.replace(/[^A-Za-z0-9_.-]/g, "_") === key)
      const target = key === "loop-events" ? old?.run : matches.length === 1 ? matches[0] : null
      if (!target) {
        log(`LEGACY-STATE-KEEP ${file}: Run 을 알 수 없다`)
        continue
      }
      if (!apply) {
        log(`LEGACY-NOTICE ${target}: ${rows.length}`)
        continue
      }
      // 읽은 자리를 적지 못하면 알림을 쌓을 때마다 되풀이되므로 쌓기 전에 쓸 수 있는지 본다
      try {
        writeFileSync(cursor, String(at))
      } catch (e) {
        log(`LEGACY-STATE-KEEP ${file}: ${String(e)}`)
        continue
      }
      // 안내성 알림이라 바로 깨우지 않고 DIGEST 로 모아 보낸다(lib/coordinator/notice-digest.ts)
      try {
        queueDigest(repo, target, "LEGACY-NOTICE", rows.map((row) => `${row.kind} ${row.text}`).join("; "))
      } catch (e) {
        log(`NOTICE-FAIL LEGACY-NOTICE ${String(e)}`)
        continue
      }
      // 아래에서 옮기지 못해 파일이 남아도 다음 정리가 같은 알림을 다시 쌓지 않게 한다
      writeFileSync(cursor, String(Math.max(...rows.map((row) => row.seq))))
    }
    if (move(file)) move(cursor)
  }
  if (existsSync(dir))
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".cursor"))) {
      if (!existsSync(join(dir, name.replace(/\.cursor$/, ".jsonl")))) move(join(dir, name))
    }
  for (const name of ["wait", "no-wait"] as const) move(state.at(name))
}
