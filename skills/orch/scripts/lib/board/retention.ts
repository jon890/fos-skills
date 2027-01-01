// 완료된 보드 사본만 만료한다. 기록에 의존하는 쪽을 하나라도 확인하지 못하면 다음 점검으로 미룬다.
import { lstatSync, realpathSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { boardRootOf } from "../../../../../modules/work-board/path.ts"
import { expireBoardHistory } from "../../../../../modules/work-board/store.ts"
import { BOARD_ITEM_ID } from "../../core/test-times.ts"
import { parseFile } from "../../core/approvals.schema.ts"
import { loadConfig } from "../config.ts"
import { registeredCheckouts } from "../coordinator/main-coordinator.ts"
import { boardKey } from "../advance/step-ready.ts"
import { cloudRecords } from "../cloud/records.ts"
import { deliveryRecords } from "../coordinator/requests.ts"
import { readRecords } from "../distribution/handoff-records.ts"
import { savedText } from "../fs.ts"
import { pendingBoardItems } from "../launch/launch-queue.ts"
import { orchDir } from "../paths.ts"
import { stateFile, type StateName } from "../state-layout.ts"
import { boardPath } from "./board-file.ts"
import { readTidy } from "./tidy-state.ts"
import { parseBoardUnmatched } from "./board-unmatched.schema.ts"

function protection(repo: string, file: string) {
  const keep = new Set([BOARD_ITEM_ID])
  const text = (name: StateName) =>
    stateFile(repo, name).read((path) => {
      const s = lstatSync(path, { throwIfNoEntry: false })
      if (lstatSync(path + ".lock", { throwIfNoEntry: false })) throw new Error("관련 기록을 쓰고 있습니다.")
      if (!s) return null
      if (!s.isFile() || s.nlink !== 1 || realpathSync(path) !== path) throw new Error("관련 기록을 확인 중입니다.")
      return savedText(stateFile(repo, name))
    })
  function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("보존 근거의 형식이 잘못되었습니다.")
    return value as Record<string, unknown>
  }
  const add = (id: unknown) => {
    if (typeof id !== "string" || !id.trim()) throw new Error("연결된 항목 번호를 확인하지 못했습니다.")
    keep.add(id)
  }
  const approvals = text("approvals.json")
  if (approvals !== null) {
    if (!approvals.trim()) throw new Error("승인 기록이 비었습니다.")
    for (const row of parseFile(approvals).entries) if (row.item !== null) add(row.item)
  }
  text("board-tidy.json")
  const tidy = readTidy(repo)
  for (const group of tidy.groups) {
    add(group.after.id)
    for (const row of group.before) add(row.item.id)
  }
  for (const group of tidy.proposals) group.ids.forEach(add)
  for (const ids of tidy.declined) ids.forEach(add)
  Object.keys(tidy.reopened).forEach(add)
  stateFile(repo, "requests").read((dir) => {
    for (let current = dir; current !== repo; current = dirname(current)) {
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (dirname(current) === current || (stat && !stat.isDirectory())) throw new Error("요청 폴더를 확인하지 못했습니다.")
    }
    if (!lstatSync(dir, { throwIfNoEntry: false })) return
    for (const name of readdirSync(dir)) {
      if (!/^(R\d+|closed)\.json$/.test(name)) continue
      const stat = lstatSync(join(dir, name))
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("요청 원본을 확인하지 못했습니다.")
    }
  })
  for (const row of cloudRecords(repo)) if (row.item !== null) add(row.item)
  // 옛 요청은 지금의 req- 접두사가 없는 항목 번호를 쓸 수 있다.
  for (const { board } of deliveryRecords(repo)) {
    add(board.to)
    if (board.from !== null) add(board.from)
  }
  for (const row of readRecords(repo)) add(row.item)
  pendingBoardItems(repo).forEach(add)
  const unmatched = text("board-unmatched.json")
  if (unmatched !== null) Object.keys(parseBoardUnmatched(JSON.parse(unmatched)).items).forEach(add)
  const issues = text("issues.json")
  if (issues !== null)
    for (const [id, value] of Object.entries(object(object(JSON.parse(issues)).items))) {
      add(id)
      const item = object(value).item
      if (item !== null) add(item)
    }
  const follow = text("board-follow.json")
  if (follow !== null) {
    const entries = object(JSON.parse(follow))
    for (const key of ["prs", "since"]) if (entries[key] !== undefined) Object.keys(object(entries[key])).forEach(add)
  }
  const checks = text("board-checks.json")
  const prefix = boardKey(file) + "#"
  if (checks !== null)
    for (const key of Object.keys(object(object(JSON.parse(checks)).checks))) {
      const split = key.lastIndexOf("#")
      if (!key.startsWith(prefix) || split <= prefix.length) throw new Error("단계 확인의 원본을 찾지 못했습니다.")
      add(key.slice(prefix.length, split))
    }
  return keep
}

export function expireLocalHistory(repo: string, now: number, owned: () => boolean) {
  if (!owned()) return null
  const file = boardPath(repo)
  // 다른 저장소의 공유 보드와 임의 설정 파일은 대신 쓰지 않는다.
  if (boardRootOf(file) !== repo || orchDir(repo) !== orchDir(repo, "") || !lstatSync(file, { throwIfNoEntry: false })) return null
  if (realpathSync(repo) !== repo || realpathSync(file) !== file) throw new Error("보드 경로를 확인하지 못했습니다.")
  return expireBoardHistory(file, now, () => {
    const listed = registeredCheckouts(true)
    if (!listed.ok || !listed.repos.includes(repo)) throw new Error("보드를 공유하는 저장소를 확인하지 못했습니다.")
    const keep = new Set<string>()
    for (const root of listed.repos) {
      if (orchDir(root) !== orchDir(root, "")) throw new Error("저장소의 작업 폴더를 확인하지 못했습니다.")
      if (root !== repo && !loadConfig(root).finish?.board) continue
      const peer = boardPath(root)
      if (peer !== file && (!lstatSync(peer, { throwIfNoEntry: false }) || realpathSync(peer) !== file)) continue
      for (const id of protection(root, file)) keep.add(id)
    }
    if (!owned() || boardPath(repo) !== file) throw new Error("루프 담당이나 보드 위치가 바뀌었습니다.")
    return keep
  }).next
}

// 등록된 루프에서만 시작한다. 틱을 추가하거나 조회 화면에서 파일을 바꾸지 않는다.
export function retentionTimer(repo: string, owned: () => boolean, log: (message: string) => void, now = Date.now) {
  let timer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    clearTimeout(timer)
    timer = undefined
  }
  function check() {
    stop()
    try {
      const next = expireLocalHistory(repo, now(), owned)
      if (next !== null) {
        timer = setTimeout(check, Math.max(1, next - now()))
        timer.unref()
      }
    } catch (error) {
      log("BOARD-HISTORY-HOLD " + (error as Error).message.replace(/\s+/g, " ").slice(0, 160))
    }
  }
  return { check, stop }
}
