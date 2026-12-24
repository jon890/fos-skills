import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isFile } from "../scripts/lib/skill_paths.ts"
import { sharedSkills } from "../scripts/team-export/export-lists.ts"

const SYNC_NAME = "scripts/team-export/export-to-team.ts"

// 이번 커밋의 공용 스킬 변경을 계기로 로컬에 받아 둔 팀 main을 조회한다. 훅은 Git에 늘 성공으로 돌아간다.
export function main(_argv: string[] = [], run: typeof spawnSync = spawnSync): number {
  const root = run("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim()
  if (!root) return 0
  const sync = join(root, SYNC_NAME)
  if (!isFile(sync)) return 0
  const shared = sharedSkills(readFileSync(sync, "utf8")) ?? []

  const done = run("git", ["diff-tree", "--root", "--first-parent", "-m", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (done.status !== 0) return 0
  const touched = done.stdout.split("\0").some((path) => {
    const [parent, name] = path.split("/")
    return shared.includes(parent === "skills" || parent === "export-only-skills" ? name : parent)
  })
  if (!touched) return 0

  const report = run(process.execPath, [sync, "--team-changes", "--cached"], { encoding: "utf8" })
  if (report.status === 0) return 0
  const detail = report.status === 3 ? report.stdout?.trimEnd() : report.stderr?.trim() || report.error?.message
  process.stdout.write(`\n공용 스킬의 팀 변경을 확인한다.\n${detail ? `${detail}\n` : ""}최신 팀 변경과 PR 조회: node ${SYNC_NAME} --team-changes\n`)
  return 0
}
