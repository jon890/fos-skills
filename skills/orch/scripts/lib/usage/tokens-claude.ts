// Claude worker 의 토큰 판독. 세션 본문 <홈>/projects/<워크트리 이름>/<세션>.jsonl 과 그 세션의 하위 에이전트
// <홈>/projects/<워크트리 이름>/<세션>/subagents/agent-*.jsonl 에서 기간 안의 assistant 응답 usage 를 더한다(model-measurement 스펙 DECISION6).
// 홈은 CLAUDE_CONFIG_DIR, ~/.claude, Orca 프로필의 home 이다. 프로필의 projects 가 ~/.claude/projects 를 가리키는 링크라 같은 파일이
// 여러 경로로 보인다. 파일은 실제 경로로 한 번만 읽고, 응답은 message.id 로 한 번만 센다(스트리밍으로 같은 id 가 여러 줄 남는다).
// 사용량은 마지막 줄, 시각은 첫 줄의 것이다. 줄마다 시각을 보면 기간 경계에 걸친 응답을 이어진 두 기간에서 모두 센다.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { profilesRoot } from "../accounts/claude-profile.ts"
import { readSessionFile, type SessionFileReader } from "./session-files.ts"
import type { SessionUsage, TokenReader, Tokens, Window } from "../../core/token-reader.ts"
import { claudeActivity, includeActivity } from "./activity.ts"
import { usageOf } from "./session-usage.ts"

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0)

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function realPathOr(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

// Claude 가 프로젝트 폴더 이름을 만드는 방식: 영숫자가 아닌 글자를 모두 -로 바꾼다.
export const claudeProjectName = (worktree: string): string => resolve(worktree).replace(/[^A-Za-z0-9]/g, "-")

export function claudeHomes(): string[] {
  const homes = [process.env.CLAUDE_CONFIG_DIR, join(homedir(), ".claude")]
  const root = profilesRoot()
  for (const id of names(root)) homes.push(join(root, id, "home"))
  return [...new Set(homes.filter((h): h is string => !!h))]
}

// 프로젝트 폴더의 세션 본문과 하위 에이전트 파일. 실제 경로로 겹치지 않게 낸다
export function claudeSessionFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of names(dir)) {
    const path = join(dir, name)
    if (name.endsWith(".jsonl")) files.push(path)
    else {
      const sub = join(path, "subagents")
      for (const agent of names(sub)) if (agent.startsWith("agent-") && agent.endsWith(".jsonl")) files.push(join(sub, agent))
    }
  }
  return files
}

type SessionTurn = { id: string; at: number; model: string | null; tokens: Tokens }

function parseTurns(text: string) {
  const turns = new Map<string, SessionTurn>()
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue
    let row: any
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(row?.timestamp)
    const usage = row?.message?.usage
    if (row?.type !== "assistant" || !usage || typeof row.message.id !== "string" || !Number.isFinite(at)) continue
    turns.set(row.message.id, {
      id: row.message.id,
      at: turns.get(row.message.id)?.at ?? at,
      // `<synthetic>` 은 Claude Code 가 지어낸 응답이라 모델이 아니다
      model: typeof row.message.model === "string" && row.message.model !== "<synthetic>" ? row.message.model : null,
      tokens: { input: num(usage.input_tokens), output: num(usage.output_tokens), cache_read: num(usage.cache_read_input_tokens), cache_write: num(usage.cache_creation_input_tokens) },
    })
  }
  return { turns: [...turns.values()], spans: claudeActivity(text) }
}

export function claudeUsage(w: Window, readFile: SessionFileReader = readSessionFile): SessionUsage | null {
  const seen = new Map<string, SessionTurn & { sub: boolean }>()
  const read = new Set<string>()
  for (const home of claudeHomes()) {
    const dir = join(home, "projects", claudeProjectName(w.worktree))
    for (const file of claudeSessionFiles(dir)) {
      const real = realPathOr(file)
      if (read.has(real)) continue
      read.add(real)
      const sub = file.split(/[\\/]/).at(-2) === "subagents"
      try {
        const parsed = readFile(real, parseTurns)
        includeActivity(w, parsed.spans)
        for (const turn of parsed.turns) if (turn.at >= w.from && turn.at < w.until) seen.set(turn.id, { ...turn, sub })
      } catch {
        continue
      }
    }
  }
  return usageOf([...seen.values()])
}

export const claudeTokens = (w: Window, readFile?: SessionFileReader): Tokens | null => claudeUsage(w, readFile)?.tokens ?? null

export const claudeReader = { dispatch: claudeTokens, usage: claudeUsage } satisfies TokenReader

// 워크트리의 Claude 세션 가운데 since(ms) 뒤에 시작한 세션의 첫 assistant 응답 모델 ID. 없거나 그런 세션이 둘 이상이면 null 이다.
// launch-worker 가 계열 이름(`fable`)으로 띄운 worker 의 실제 모델을 띄우기 기록에 남기려고 부른다.
// 세션의 시작은 파일의 첫 `timestamp` 다. 파일 수정 시각으로 고르지 않는다. 같은 워크트리의 옛 세션이 나중에 갱신돼도 그 세션의 모델을 읽지 않는다.
// 응답도 since 뒤의 것만 본다. `<synthetic>` 같은 가짜 응답은 건너뛴다
export function claudeModelOf(worktree: string, since: number): string | null {
  // Claude 는 실제 경로(/private/var/…)로 폴더 이름을 만든다. 받은 경로와 실제 경로를 모두 본다
  let real = worktree
  try {
    real = realpathSync(worktree)
  } catch {
    /* 없는 경로면 받은 그대로 */
  }
  const projects = [...new Set([claudeProjectName(worktree), claudeProjectName(real)])]
  const sessions = new Map<string, string | null>()
  for (const home of claudeHomes())
    for (const project of projects) {
      const dir = join(home, "projects", project)
      for (const name of names(dir)) {
        if (!name.endsWith(".jsonl")) continue
        const file = join(dir, name)
        try {
          if (statSync(file).mtimeMs < since) continue
          let started: number | null = null
          let model: string | null = null
          for (const line of readFileSync(file, "utf8").split("\n")) {
            if (!line.trim()) continue
            let row: { type?: unknown; timestamp?: unknown; message?: { model?: unknown } }
            try {
              row = JSON.parse(line)
            } catch {
              continue
            }
            const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN
            if (started === null && Number.isFinite(at)) started = at
            if (row.type === "assistant" && Number.isFinite(at) && at >= since && typeof row.message?.model === "string" && row.message.model.startsWith("claude-")) {
              model = row.message.model
              break
            }
          }
          if (started !== null && started >= since) sessions.set(realPathOr(file), model)
        } catch {
          /* 쓰는 중인 줄이나 지워진 파일은 건너뛴다 */
        }
      }
    }
  if (sessions.size !== 1) return null
  return [...sessions.values()][0]
}
