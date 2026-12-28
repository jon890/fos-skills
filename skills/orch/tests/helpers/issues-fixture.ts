// 이슈 추적 테스트(issues*.spec.ts, launch-issue.spec.ts)의 준비. claims-fixture.ts 의 GitHub 메모리 모델 상태 파일과 임시 저장소를 쓴다.
// 기본: 공개 저장소 jon890/fos-skills, 기본 브랜치 main 에 기능 스펙 docs/features/a/spec.md, 보드 기능 항목 feat-a(doing, 이슈 없음),
//   설정 issues.enabled true, 낱말 목록 한 줄(secret-word), self 가 있는 머신 정책.

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { claimFixture, inClaim, PEER, withClaimPorts, type ClaimFixture } from "./claims-fixture.ts"
import { callMain } from "../fixtures/in-process.ts"

export const SLUG = "jon890/fos-skills"
export const FOLDER = "docs/features/a"
export const SPEC_TEXT = "# 기능 A 를 만든다\n\n확인: 2026-12-07\n\n## 목표\n\n기능 A 의 목표 첫 문장이다. 둘째 문장이다. 셋째 문장이다.\n\n## 범위\n\n범위\n"
export const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url))

export type IssueFixture = ClaimFixture & { config: string; words: string }

export type IssueOptions = {
  config?: Record<string, unknown> | null
  words?: string[] | null
  repo?: { visibility: string; owner: string; ownerType?: string; default_branch: string } | null
  spec?: string | null
  items?: Array<Record<string, unknown>>
  gh?: Record<string, unknown>
  self?: boolean
}

export function issueFixture(opts: IssueOptions = {}): IssueFixture {
  const f = claimFixture([], {}, null)
  const items = opts.items ?? [{ id: "feat-a", title: "기능 A", status: "doing", feature: FOLDER, "feature-repo": f.repo, details: ["1. 기능 technical-design"] }]
  writeFileSync(f.board, JSON.stringify({ items }))
  const config = join(f.repo, ".orch", "config.json")
  if (opts.config !== null) writeFileSync(config, JSON.stringify(opts.config ?? { issues: { enabled: true } }))
  const words = join(f.root, "private-words.txt")
  if (opts.words !== null) writeFileSync(words, (opts.words ?? ["secret-word"]).join("\n") + "\n")
  const state = JSON.parse(readFileSync(f.state, "utf8"))
  state.issues = {}
  state.repos = opts.repo === null ? {} : { [SLUG]: opts.repo ?? { visibility: "public", owner: "jon890", default_branch: "main" } }
  state.files = opts.spec === null ? {} : { [`${SLUG}:main:${FOLDER}/spec.md`]: opts.spec ?? SPEC_TEXT }
  Object.assign(state, opts.gh ?? {})
  writeFileSync(f.state, JSON.stringify(state))
  if (opts.self === false) {
    const policyFile = f.env.ORCH_MULTI_MAC_POLICY!
    const policy = JSON.parse(readFileSync(policyFile, "utf8"))
    delete policy.self
    writeFileSync(policyFile, JSON.stringify(policy))
  }
  f.env.ORCH_PRIVATE_WORDS = words
  f.env.ORCH_GH_CACHE = "0"
  mkdirSync(join(f.repo, ".orch", "state"), { recursive: true })
  return { ...f, config, words }
}

// 공개용 칸이 있는 새 형식 지시서. loop 는 프론트매터의 loop 값이고 shown 이 없으면 공개용 칸도 없다. 본문의 배경과 할 일은 이슈에 나가면 안 되는 글이다
export function publicSpec(title: string, loop: string, shown?: { summary: string; done: string[] }, id = "bug"): string {
  const head = [
    "version: 1",
    "kind: work",
    "branch: fix/a",
    "common: /specs/spec-common.md",
    "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
    `board: {id: ${id}}`,
    `loop: ${loop}`,
    "permissions: []",
    ...(shown ? [`public: ${JSON.stringify(shown)}`] : []),
  ]
  return `---\n${head.join("\n")}\n---\n# ${title}\n\n## 배경\n\n내부 서버에서 멈췄다.\n\n## 할 일\n\n내부 설정을 고친다.\n`
}

// 받아 둔 origin 의 기본 브랜치에 이슈 양식을 커밋한다. 열쇠는 파일 이름이다
export function issueTemplatesOnMain(f: ClaimFixture, templates: Record<string, string>): void {
  const dir = join(f.repo, ".github", "ISSUE_TEMPLATE")
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(templates)) writeFileSync(join(dir, name), text)
  for (const args of [
    ["add", ".github"],
    ["commit", "-q", "-m", "양식"],
    ["update-ref", "refs/remotes/origin/main", "HEAD"],
  ]) {
    const done = f.git.run(args, { cwd: f.repo })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
  }
}

export function ghState(f: ClaimFixture): {
  calls: string[]
  issues: Record<string, { title: string; body?: string; state?: string; comments: Array<{ id: number; login: string; body: string }>; assignees: string[]; reason?: string }>
  projects?: string[]
} {
  return JSON.parse(readFileSync(f.state, "utf8"))
}

export function patchGh(f: ClaimFixture, patch: Record<string, unknown>): void {
  writeFileSync(f.state, JSON.stringify({ ...JSON.parse(readFileSync(f.state, "utf8")), ...patch }))
}

export function boardItems(f: ClaimFixture): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(f.board, "utf8")).items
}

export function issueRecords(f: ClaimFixture): { baseline: Record<string, string[]>; items: Record<string, Record<string, unknown>>; closures: Record<string, Record<string, unknown>> } {
  try {
    return JSON.parse(readFileSync(join(f.repo, ".orch", "state", "issues.json"), "utf8"))
  } catch {
    return { baseline: {}, items: {}, closures: {} }
  }
}

// orch 스크립트 하나의 main 을 fixture 환경으로 같은 프로세스에서 부른다. GitHub 는 상태 파일의 메모리 모델이다
export async function orch(f: ClaimFixture, script: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const done = await withClaimPorts(f, () => callMain(join(SCRIPTS, script), args, { cwd: f.repo, env: { ...f.env, ...env } }))
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

export const boardIssue = (f: ClaimFixture, ...args: string[]) => orch(f, "board/board-issue.ts", [...args, "--repo", f.repo])

export const creates = (f: ClaimFixture): string[] => ghState(f).calls.filter((call) => call.includes(" issue create "))

// 설정을 켠 뒤 올린 항목처럼 기존 항목 목록을 비워 둔다
export function emptyBaseline(f: ClaimFixture): void {
  writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [realpathSync(f.repo)]: [] }, items: {} }))
}

export const inIssues = inClaim

// 넘긴 기록과 받은 기록. day 는 기록한 날이고 파일 이름의 시각도 같다
export function putHandoff(f: ClaimFixture, day: number, record: Record<string, unknown>): void {
  const dir = join(f.repo, ".orch", "state", "handoffs")
  mkdirSync(dir, { recursive: true })
  const id = `ho-202612${String(day).padStart(2, "0")}000000-ab`
  const recordedAt = `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ version: 1, id, issue: `https://github.com/${SLUG}/issues/1`, item: "feat-a", peer: { id: PEER.id }, recordedAt, ...record }))
}
