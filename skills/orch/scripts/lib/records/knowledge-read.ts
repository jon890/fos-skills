// 지식 후보 폴더(<orch 루트>/knowledge/)를 읽기만 하는 모듈. 쓰기와 잠금은 lib/records/knowledge.ts 가 소유한다.
// 요청 모듈과 세션 마무리가 후보를 읽어도 순환 import 가 생기지 않게 core/knowledge.ts 와 paths.ts 와 node 내장 모듈만 쓴다.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { type Candidate, kindOf, parse } from "../../core/knowledge.ts"
import { pathOf } from "../paths.ts"

export type Scan = { candidates: Candidate[]; broken: string[] }

export function knowledgeDir(repo: string): string {
  return pathOf("knowledge", repo)
}

// 폴더가 없으면 빈 결과다. README.md 와 `.` 으로 시작하는 파일은 후보가 아니다
export function scan(dir: string): Scan {
  const out: Scan = { candidates: [], broken: [] }
  let names: string[]
  try {
    names = readdirSync(dir).sort()
  } catch {
    return out
  }
  for (const name of names) {
    if (!name.endsWith(".md") || name === "README.md" || name.startsWith(".")) continue
    const file = join(dir, name)
    try {
      if (!statSync(file).isFile()) continue
    } catch {
      continue
    }
    const found = parse(readFileSync(file, "utf8"), name.slice(0, -3))
    if (found && found.values["주제"]) out.candidates.push(found)
    else out.broken.push(file)
  }
  return out
}

// 묶음의 후보 가운데 다른 저장소로 보낼 것. 저장소 문서 후보와 이미 처리한 후보는 뺀다
export function sendCandidates(dir: string, day: { candidates: Record<string, number> }): Array<{ candidate: Candidate; count: number }> {
  const all = new Map(scan(dir).candidates.map((c) => [c.id, c]))
  const list: Array<{ candidate: Candidate; count: number }> = []
  for (const [id, count] of Object.entries(day.candidates)) {
    const candidate = all.get(id)
    if (!candidate || candidate.status !== "후보" || kindOf(candidate) === "저장소 문서" || kindOf(candidate) === null) continue
    list.push({ candidate, count })
  }
  return list
}

// 이 후보들 가운데 다른 저장소로 보낼 것이 있는지. 저장소 문서 후보뿐이면 보내기가 아니라 승인 확인이 승인을 쓴다
export function hasSendCandidates(repo: string, candidates: Record<string, number>): boolean {
  return sendCandidates(knowledgeDir(repo), { candidates }).length > 0
}
