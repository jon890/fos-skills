// 공개 지식 경로를 바꾸는 PR 의 머지 검사(스펙 REQ3, 설계 「첫 공개와 머지 검사」).
// 머지 큐(queue/steps/merge.ts), 머지 준비 공통 판정(lib/pr/merge-readiness.ts), 보호 검사 진입점(knowledge/verify-public-merge.ts)이
// 같은 함수를 부른다. PR 의 코드와 설정은 실행하지 않고 git 객체를 데이터로만 읽는다.
//
// 차례:
//   1. `git diff --name-status -M -z <base>...<head>` 로 PR 이 바꾼 파일을 읽는다. 이름 변경은 옛 경로와 새 경로를 함께 본다
//   2. 공개 경로(docs/knowledge/public/)에 닿은 변경이 없고 합친 트리에서도 공개 경로가 바뀌지 않으면 none 이다. 공개 경로 밖 PR 은 기존 머지 경로를 그대로 쓴다
//   3. `git merge-tree --write-tree <base> <head>` 로 최신 base 와 head 를 합친 트리를 만든다. 충돌이나 실패는 unknown(보류)이다
//   4. 합친 트리에서 PR 이 더하거나 고친 공개 문서와, 기준 브랜치에서 합친 트리로 바뀌는 공개 문서마다 파일 꼴, 문서 꼴, 자동 공개 규칙(core/knowledge-public.ts 의 checkAutomatic)을 본다
// 결과는 pass, blocked(위반 사유만, 값은 넣지 않는다), unknown(검사 불가), none(공개 경로 변경 없음)이다.
// 검사한 base 와 head 를 결과에 넣는다. 호출자는 머지 직전에 같은 base 와 head 인지 다시 맞춘다.

import { checkDocFile, keyOfPath, underPublic } from "../../core/knowledge-public.ts"
import { run } from "../proc.ts"

export type PublicMergeCheck =
  | { verdict: "none"; base: string; head: string }
  | { verdict: "pass"; base: string; head: string; tree: string; paths: string[] }
  | { verdict: "blocked"; base: string; head: string; reasons: string[] }
  | { verdict: "unknown"; base: string; head: string; reason: string }

type Change = { status: string; from: string | null; to: string | null }

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200)

function git(cwd: string, args: string[]) {
  return run(["git", "-C", cwd, ...args], { timeoutMs: 120_000 })
}

// -z 출력: 상태\0경로\0, 이름 변경과 복사는 상태\0옛 경로\0새 경로\0
export function parseNameStatus(stdout: string): Change[] | null {
  const parts = stdout.split("\0")
  if (parts.at(-1) === "") parts.pop()
  const out: Change[] = []
  for (let i = 0; i < parts.length;) {
    const status = parts[i++]
    if (!/^[ACDMRTUX]\d*$/.test(status)) return null
    if (status[0] === "R" || status[0] === "C") {
      const from = parts[i++]
      const to = parts[i++]
      if (from === undefined || to === undefined) return null
      out.push({ status: status[0], from: status[0] === "R" ? from : null, to })
    } else {
      const p = parts[i++]
      if (p === undefined) return null
      out.push({ status, from: status === "D" ? p : null, to: status === "D" ? null : p })
    }
  }
  return out
}

// 두 커밋(또는 트리)의 차이에 공개 경로가 있는지. 목록을 읽지 못하면 있다고 보고, 뒤의 조회가 unknown 으로 끝낸다
function publicChanged(cwd: string, revs: string[]): boolean {
  const landed = git(cwd, ["diff", "--name-only", "-z", "--no-renames", ...revs])
  return landed.code !== 0 || landed.stdout.split("\0").some((p) => p !== "" && underPublic(p))
}

export function checkPublicMerge(cwd: string, base: string, head: string): PublicMergeCheck {
  const at = { base, head }
  const diff = git(cwd, ["diff", "--name-status", "-M", "-z", `${base}...${head}`])
  if (diff.code !== 0 || diff.timedOut) return { verdict: "unknown", ...at, reason: `변경 목록을 읽지 못했다: ${oneLine(diff.stderr) || `종료 코드 ${diff.code}`}` }
  const changes = parseNameStatus(diff.stdout)
  if (!changes) return { verdict: "unknown", ...at, reason: "변경 목록 꼴을 읽지 못했다" }
  const touched = changes.filter((c) => (c.from !== null && underPublic(c.from)) || (c.to !== null && underPublic(c.to)))
  // PR 이 공개 경로를 건드리지 않아도, 기준 브랜치가 그 파일을 공개 경로로 옮겼으면 고침이 공개 문서에 합쳐진다.
  // 기준 브랜치도 갈라진 뒤 공개 경로를 바꾸지 않았으면 그럴 수 없으므로 합치기를 계산하지 않는다
  if (!touched.length && !publicChanged(cwd, [`${head}...${base}`])) return { verdict: "none", ...at }
  const reasons: string[] = []
  for (const c of touched) if (!["A", "M", "D", "R", "C"].includes(c.status)) reasons.push(`${c.to ?? c.from} 변경 종류 ${c.status}`)
  // 지운 문서와 공개 경로 밖으로 옮긴 문서는 공개 내용을 늘리지 않는다. 더하거나 고친 문서만 합친 내용으로 본다
  const written = touched.map((c) => c.to).filter((p): p is string => p !== null && underPublic(p))
  const merged = git(cwd, ["merge-tree", "--write-tree", base, head])
  // 충돌하면 종료 코드 1 과 함께 첫 줄에 트리를 낸다. 다른 실패는 트리 없이 끝난다
  const tree = merged.stdout.split("\n")[0].trim()
  const hasTree = /^[0-9a-f]{40,64}$/.test(tree)
  // 공개 경로를 건드리지 않은 PR 은 합친 트리에서도 공개 경로가 그대로면 충돌하더라도 기존 머지 경로가 판정한다. 계산 실패는 아래에서 unknown 이다
  if (!touched.length && hasTree && !merged.timedOut && (merged.code === 0 || merged.code === 1) && !publicChanged(cwd, [base, tree])) return { verdict: "none", ...at }
  if (merged.code === 1 && hasTree) return { verdict: "unknown", ...at, reason: "최신 기준 브랜치와 합치면 충돌한다" }
  if (merged.code !== 0 || merged.timedOut || !hasTree) return { verdict: "unknown", ...at, reason: `합친 트리를 계산하지 못했다: ${oneLine(merged.stderr) || `종료 코드 ${merged.code}`}` }
  // 기준 브랜치가 문서 이름을 바꿨으면 PR 의 고침이 새 이름에 합쳐진다. 기준에서 합친 트리로 바뀌는 공개 경로도 본다
  const landed = git(cwd, ["diff", "--name-only", "-z", "--no-renames", base, tree])
  if (landed.code !== 0 || landed.timedOut) return { verdict: "unknown", ...at, reason: `합친 트리의 변경을 읽지 못했다: ${oneLine(landed.stderr) || `종료 코드 ${landed.code}`}` }
  // 합친 트리에서 사라진 경로는 아래에서 건너뛰므로 결과에도 넣지 않는다
  const extra = landed.stdout.split("\0").filter((p) => p && underPublic(p) && !written.includes(p))
  const paths = [...written]
  for (const p of [...written, ...extra]) {
    const listed = git(cwd, ["ls-tree", "-z", tree, "--", p])
    if (listed.code !== 0) return { verdict: "unknown", ...at, reason: `${p} 를 합친 트리에서 찾지 못했다` }
    const entry = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t/.exec(listed.stdout)
    // 합친 결과에서 base 쪽이 지웠으면 남지 않는다. 그 경로는 공개되지 않는다
    if (!entry) continue
    if (!written.includes(p)) paths.push(p)
    if (keyOfPath(p) === null) {
      reasons.push(`${p} 파일 이름이나 위치`)
      continue
    }
    const [, mode, type, object] = entry
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      reasons.push(`${p} 일반 파일이 아니다`)
      continue
    }
    const blob = git(cwd, ["cat-file", "blob", object])
    if (blob.code !== 0) return { verdict: "unknown", ...at, reason: `${p} 를 읽지 못했다` }
    const checked = checkDocFile(blob.stdout, p)
    if (checked.verdict === "blocked") reasons.push(`${p} ${checked.reasons.join(", ")}`)
  }
  if (reasons.length) return { verdict: "blocked", ...at, reasons }
  return { verdict: "pass", ...at, tree, paths: paths.sort() }
}

// 머지 큐와 머지 준비 판정이 보여 줄 한 줄. pass 와 none 은 null 이다
export function mergeProblem(check: PublicMergeCheck): string | null {
  if (check.verdict === "blocked") return `공개 지식 검사 위반: ${check.reasons.join("; ")}`
  if (check.verdict === "unknown") return `공개 지식 검사 불가: ${check.reason}`
  return null
}
