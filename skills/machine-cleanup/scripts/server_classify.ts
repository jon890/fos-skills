#!/usr/bin/env node
// 서버 조사 JSON 에 등급과 원인 판정을 붙여 보고하고, 지울 수 있는 후보를 승인 파일에 적는다. 이 컴퓨터에서 돈다. 읽기 전용이다.
//
// 사용법:
//   server_classify.ts SURVEY --target TARGET [--json-out FILE] [--clearance-out FILE] [--git-out FILE] [--orphans-out FILE] [--hermes-out FILE] [--images-out FILE]
//
// SURVEY 는 server_survey.ts 의 출력, TARGET 은 server_target.ts 의 출력이다. 등급 규칙은 references/linux-targets.md 가 소유하고,
// 이 스크립트는 그 규칙대로 후보마다 등급(유지, 안전, 확인 필요)과 이유를 붙인다.
// 설정이 없는 서버와 있는 서버가 같은 코드를 지난다. 설정에 적지 않은 항목은 조사에 없고, 그 이유를 「건너뛴 항목」 절에 적는다.
// 이미지 규칙은 설정의 configured_images 로 갈린다. 있으면 설정이 가리키는 것을 남긴다. 없으면 어느 서버에나 쓰는 규칙(commonImageGrade)이다.
// 유지 등급은 승인 후보에 넣지 않는다. 유지인데 규칙보다 많이 남은 것은 매일 정리 시각과 비교해
// `정상(마지막 매일 정리 뒤에 생김)` 이나 `원인 확인 필요: <용도>` 를 붙인다. 시각을 모르는 백업이 있으면 정상이라고 하지 않는다.
// 「명시적 정리」 백업은 보관 칸의 「최신 N개」 를 keep 으로 붙여 server_delete.ts backup --keep N 으로 지우게 한다.
// 보관 규칙 표에 없는 백업 용도는 「표에 올릴 용도」 로 따로 낸다. 관리자 권한이 필요한 정리는 사용자 터미널용 명령 문자열만 낸다.
// 설정의 owned_paths 가 링크로 거치는 자리도 지킨다. 어디를 거치는지 모르는 지킬 경로가 하나라도 있으면(옛 조사 파일이면 모두 모른다)
// 통째로 비우거나 지우는 자리를 후보로 내지 않고 그 이유를 보인다.
// npm 과 pnpm 캐시는 도구가 답한 실제 폴더도 지킬 경로와 비교한다. 그 폴더를 읽지 못했으면 후보로 내지 않는다.
// 메모리 절은 제안만 낸다. 조사만 하는 저장소(survey_only)의 항목은 승인 후보에 넣지 않는다.
// Hermes 세션은 부모·자식 트리 단위로 보고, 트리 안에 assistant 에 연결된 세션이나 30일 안에 활동한 세션이 있으면 트리 전체를 뺀다.
// 연결 조회가 실패했으면 Hermes 후보를 하나도 내지 않는다. 후보는 출처(source)별 묶음으로 보이고, 사람이 다시 이어 쓰는
// 채팅 출처(discord)는 권장 묶음에서 뺀다. --hermes-out 은 `출처<탭>profile:세션` 줄을 쓴다.
// --git-out 은 브랜치와 워크트리 삭제 입력(delete_branches.ts 가 읽는 survey_git 형식, 조사만 하는 저장소 제외),
// --orphans-out 은 워크트리가 사라진 대화 기록 삭제 입력(delete_sessions.ts 형식)을 쓴다. 둘 다 서버의 경로를 담는다.
// --images-out 은 `등급<탭>태그=이미지ID<탭>묶음|하나씩` 줄(태그가 없으면 이미지 ID)을 쓴다. 승인한 항목을 server_delete.ts images 에 그대로 넘겨
// 실행 때 태그가 조사 때의 이미지를 가리키는지 확인하게 한다.
// --clearance-out 은 승인 파일이다. server_delete.ts 는 이 파일에 있는 것만 지운다. 다른 --*-out 파일보다 뒤에 쓰고 그 해시를 담는다.
//
// 「실행 차단」: 설정 파일에 문제가 있거나, 설정이 있는 서버에서 필수 조사(Docker, 백업 루트, git 저장소, 대화 기록, Hermes, 휴지통, 경로)가
// 실패하면 그 서버는 아무것도 지우지 않는다. 종료 코드는 3 이고, 삭제 입력 파일과 승인 후보를 비운다. 보고는 그대로 낸다.
// 설정이 없는 서버에서는 읽지 못한 부분만 후보에서 빠진다.
//
// 종료 코드: 0 완료, 2 입력 오류, 3 완료했으나 실행 차단된 범주가 있음.

import { readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { isMain, write } from "./io.ts"
import { canonical, fromRemoteRegistry, parseRef, RECENT_SEC } from "./lib/image_refs.ts"
import { keepReason, pathOwner, plainPath, type RealPaths, unsurePaths } from "./lib/owned_paths.ts"
import { type Json, OPTIONAL_ITEMS } from "./lib/server_config.ts"
import { type Blocked, type Clearance, digest, loadTarget, type Target } from "./lib/server_state.ts"
import { shq } from "./lib/session.ts"

const USAGE = "usage: server_classify.ts SURVEY --target TARGET [--json-out FILE] [--clearance-out FILE] [--git-out FILE] [--orphans-out FILE] [--hermes-out FILE] [--images-out FILE]\n"

export const HERMES_DAYS = 30
// 사람이 채팅 스레드에서 다시 이어 쓸 수 있는 출처. 후보여도 권장 묶음에 넣지 않는다
export const CHAT_SOURCES = new Set(["discord"])
const DAY = 86400

export function human(size: number | null | undefined): string {
  if (size === null || size === undefined) return "-"
  let n = size
  for (const unit of ["B", "K", "M", "G", "T"]) {
    if (n < 1024 || unit === "T") return unit === "B" ? `${n}B` : `${n.toFixed(1)}${unit}`
    n /= 1024
  }
  return "-"
}

// 관리자 권한이 필요한 명령을 사용자의 터미널에 붙여 넣을 꼴로 만든다
export function sudoCommand(target: Pick<Target, "host" | "uid">, command: string): string {
  const full = target.uid === 0 ? command : `sudo ${command}`
  return target.host === null ? full : `ssh -t ${target.host} ${shq(full)}`
}

// ---------- 백업 ----------

export type Grade = { grade: "유지" | "안전" | "확인 필요"; reason: string }

// 보관 칸의 「최신 N개」 에서 N. 없으면 null
export const keptCount = (rule: string | null): number | null => {
  const m = /최신 (\d+)개/.exec(rule ?? "")
  return m ? Number(m[1]) : null
}

// 「백업」 표의 보관 칸을 등급으로 옮긴다. 「명시적 정리」 는 남길 개수가 있어야 안전이다(remote_delete.ts backup --keep N)
export function backupGrade(rule: string | null): Grade & { keep?: number } {
  if (rule === null) return { grade: "확인 필요", reason: "보관 규칙 표에 없다" }
  if (rule.includes("명시적 정리")) {
    const keep = keptCount(rule)
    if (keep === null) return { grade: "확인 필요", reason: `명시적 정리인데 남길 개수가 없다. 사람이 정한다(${rule})` }
    if (/별 최신/.test(rule)) return { grade: "확인 필요", reason: `대상별로 남길 개수라 사람이 정한다(${rule})` }
    return { grade: "안전", reason: `최신 ${keep}개만 남기고 오래된 것을 지운다(${rule})`, keep }
  }
  if (rule.includes("사람이")) return { grade: "확인 필요", reason: `사람이 정한다(${rule})` }
  if (/매일 정리|최신 \d+개|timer|타이머|보존 기간/.test(rule)) return { grade: "유지", reason: `자동 정리가 소유한다(${rule})` }
  return { grade: "확인 필요", reason: `보관 칸을 읽지 못했다(${rule})` }
}

const NO_PRUNE_TIME = "판정하지 못함(설정에 daily_prune 이 없다)"

// 유지 백업이 규칙보다 많이 남았는지 본다. 판정할 수 없거나 많지 않으면 null
export function backupOverRetention(row: Json, lastPrune: number | null): string | null {
  const rule: string | null = row.rule
  if (!rule) return null
  const keep = keptCount(rule)
  if (keep === null) return null
  // `{서비스}` 자리 없이 「서비스별」 규칙이 붙은 용도는 한 폴더에 여러 서비스가 섞여 개수로 판정하지 않는다
  if (/별 최신/.test(rule) && !String(row.rule_key ?? "").includes("{")) return null
  const entries: Json[] = row.entries ?? []
  if (entries.length <= keep) return null
  if (lastPrune === null) return NO_PRUNE_TIME
  const unknown = entries.some((e) => e.mtime === null)
  const beforePrune = entries.filter((e) => e.mtime !== null && e.mtime <= lastPrune).length
  return !unknown && beforePrune <= keep ? "정상(마지막 매일 정리 뒤에 생김)" : `원인 확인 필요: ${row.label}`
}

// ---------- 이미지 ----------

const globRe = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, ".*")}$`)

export function ownerOf(image: Json, owned: Json[]): Json | null {
  const names = [...(image.tags ?? []), ...(image.repos ?? [])]
  return owned.find((o) => names.some((n) => globRe(o.pattern).test(n))) ?? null
}

const pullNote = (again: boolean, containerd: boolean): string =>
  again ? "레지스트리에서 다시 받을 수 있다" : `다시 받을 수 없거나 확인하지 못했다${containerd ? "(이 엔진은 직접 빌드한 이미지에도 digest 를 붙인다)" : ""}`

// containerd 와 own 은 canPullAgain 이 본다. containerd 를 모르면 다시 받을 수 있다고 하지 않는다
export function imageGrade(image: Json, owned: Json[], containerd = true, own: string[] = []): Grade & { owner?: string } {
  const o = ownerOf(image, owned)
  if (o) return { grade: "유지", reason: `${o.owner} 가 소유한다`, owner: o.pattern }
  if (image.configured) return { grade: "유지", reason: "설정이 가리킴. 컨테이너가 없어도 작업이 생기면 바로 쓴다" }
  if (image.running_other_version) return { grade: "확인 필요", reason: `실행 중인 다른 버전이 있다. ${pullNote(canPullAgain(image, containerd, own), containerd)}` }
  return { grade: "확인 필요", reason: "쓰는 곳이 없어 보인다. 저장소에서 이름을 찾아 쓰는 곳이 없을 때만 지운다" }
}

// 어느 서버에나 쓰는 규칙. 무엇이 중요한지 모르는 서버라, 방금 받은 것은 남기고 다시 받을 수 있는지로 나눈다.
// single 이면 묶음으로 고르지 않고 하나씩 고른다
export function commonImageGrade(image: Json, now: number, containerd: boolean, own: string[] = []): Grade & { single?: boolean } {
  if (isRecent(image, now)) return RECENT
  const again = canPullAgain(image, containerd, own)
  const reason = `쓰는 컨테이너가 없다. ${pullNote(again, containerd)}`
  return again ? { grade: "확인 필요", reason: `${reason}${image.tagged ? "" : ". 언제 받았는지는 모른다"}` } : { grade: "확인 필요", reason, single: true }
}

const canPullAgain = (image: Json, containerd: boolean, own: string[]): boolean => !containerd && (image.digests ?? []).some((d: string) => fromRemoteRegistry(d, own))

const RECENT: Grade = { grade: "유지", reason: "받거나 만든 지 24시간이 안 됐다. 배포가 곧 쓸 수 있다" }
const isRecent = (image: Json, now: number): boolean => Math.max(image.tagged ?? 0, createdSec(image) ?? 0) > now - RECENT_SEC

const createdSec = (image: Json): number | null => {
  const t = Date.parse(image.created)
  return Number.isNaN(t) ? null : t / 1000
}

// 개수 규칙(keep)이 있는 소유 이미지가 규칙보다 많이 남았는지 본다
export function imageOverRetention(images: Json[], owned: Json[], lastPrune: number | null): { pattern: string; count: number; keep: number; verdict: string }[] {
  const out: { pattern: string; count: number; keep: number; verdict: string }[] = []
  for (const o of owned) {
    if (o.keep === undefined) continue
    const mine = images.filter((i) => ownerOf(i, [o]))
    if (mine.length <= o.keep) continue
    if (lastPrune === null) {
      out.push({ pattern: o.pattern, count: mine.length, keep: o.keep, verdict: NO_PRUNE_TIME })
      continue
    }
    const before = mine.filter((i) => (createdSec(i) ?? 0) <= lastPrune).length
    out.push({ pattern: o.pattern, count: mine.length, keep: o.keep, verdict: before <= o.keep ? "정상(마지막 매일 정리 뒤에 생김)" : `원인 확인 필요: ${o.pattern}` })
  }
  return out
}

// ---------- 경로 ----------

const PATH_GRADES: Record<string, Grade & { command?: string; sudo?: boolean }> = {
  "~/.npm": { grade: "안전", reason: "다시 받으면 되는 사본이다", command: "npm cache clean --force" },
  "~/.local/share/pnpm": { grade: "안전", reason: "다시 받으면 되는 사본이다", command: "pnpm store prune" },
  "~/.local/share/Trash": { grade: "확인 필요", reason: "사람이나 다른 세션이 옮긴 파일이다. 휴지통 절에서 항목별로 고른다" },
  "~/.cache": { grade: "확인 필요", reason: "하위 폴더별로 고른다" },
  "/var/cache/apt": { grade: "안전", reason: "패키지 내려받기 사본이다", command: "apt-get clean", sudo: true },
  "/tmp": { grade: "유지", reason: "시스템이 정리한다. 참고로만 보인다" },
  "/var/tmp": { grade: "유지", reason: "시스템이 정리한다. 참고로만 보인다" },
  "/var/log": { grade: "유지", reason: "로그 회전이 소유한다. journal 은 따로 본다" },
}

export function pathGrade(row: Json): Grade & { command?: string; sudo?: boolean } {
  if (row.owner) return { grade: "유지", reason: `${row.owner} 가 소유한다` }
  return PATH_GRADES[row.path] ?? { grade: "확인 필요", reason: "규칙이 없는 경로다" }
}

// 홈 바로 아래 큰 폴더. 고정 경로 규칙이 없어 모두 확인 필요다. 사본 이름이면 이유를 따로 붙인다
export function homeDirGrade(row: Json): Grade {
  if (row.copy) return { grade: "확인 필요", reason: "실패한 작업이나 백업이 남긴 사본으로 보인다. 비밀 파일 사본이 들었을 수 있어 내용을 본 뒤 지운다" }
  return { grade: "확인 필요", reason: "홈 아래 큰 폴더다. 다른 절이 다루는 경로가 들었을 수 있다" }
}

// ---------- Hermes ----------

export type HermesCandidate = { profile: string; root: string; source: string; activity: number; sessions: number }

// profile 마다 세션 트리를 만들고, 연결이나 최근 활동이 없는 트리의 루트만 후보로 낸다
export function hermesCandidates(hermes: Json, now: number, days = HERMES_DAYS): { candidates: HermesCandidate[] } | { error: string } {
  if (!hermes || hermes.error) return { error: hermes?.error ?? "Hermes 조사 결과가 없다" }
  if (hermes.linked_error || !Array.isArray(hermes.linked)) return { error: hermes.linked_error ?? "assistant 연결 세션 목록이 없다" }
  // 조회 명령이 오류 문구나 표를 내고 0 으로 끝나면 연결된 세션을 하나도 모르는 채로 지우게 된다
  const known = new Set((hermes.profiles ?? []).flatMap((p: Json) => (p.sessions ?? []).map(([id]: any[]) => id)))
  if (hermes.linked.length && known.size && !hermes.linked.some((id: string) => known.has(id)))
    return { error: "assistant 연결 세션 목록이 세션 DB 와 하나도 맞지 않는다. linked 명령의 출력을 확인한다" }
  const linked = new Set<string>(hermes.linked)
  const cutoff = now - days * DAY
  const out: HermesCandidate[] = []
  for (const p of hermes.profiles ?? []) {
    if (p.error) continue
    const sessions: Json[] = p.sessions.map(([id, parent, source, activity]: any[]) => ({ id, parent, source, activity }))
    const byId = new Map(sessions.map((s) => [s.id, s]))
    const rootOf = (s: Json): string => {
      const seen = new Set<string>()
      let cur = s
      while (cur.parent && byId.has(cur.parent) && !seen.has(cur.id)) {
        seen.add(cur.id)
        cur = byId.get(cur.parent)!
      }
      return cur.id
    }
    const trees = new Map<string, Json[]>()
    for (const s of sessions) trees.set(rootOf(s), [...(trees.get(rootOf(s)) ?? []), s])
    for (const [root, members] of trees) {
      if (members.some((m) => linked.has(m.id) || m.activity >= cutoff)) continue
      const r = byId.get(root)!
      out.push({ profile: p.profile, root, source: r.source, activity: Math.max(...members.map((m) => m.activity)), sessions: members.length })
    }
  }
  return { candidates: out.sort((a, b) => a.activity - b.activity) }
}

// 출처별 묶음. 권장 묶음(채팅 출처가 아닌 것)을 앞에 두고 개수가 많은 순서다
export function hermesBySource(candidates: HermesCandidate[]): [string, HermesCandidate[]][] {
  const groups = new Map<string, HermesCandidate[]>()
  for (const c of candidates) groups.set(c.source || "?", [...(groups.get(c.source || "?") ?? []), c])
  return [...groups].sort((a, b) => Number(CHAT_SOURCES.has(a[0])) - Number(CHAT_SOURCES.has(b[0])) || b[1].length - a[1].length)
}

// ---------- 메모리 ----------

export function memorySuggestions(memory: Json): string[] {
  const out: string[] = []
  if (!memory || memory.error) return out
  for (const c of memory.containers ?? []) {
    if (c.limit && c.usage && c.usage / c.limit >= 0.9) out.push(`${c.name}: 메모리 사용이 한도의 ${Math.round((c.usage / c.limit) * 100)}% 다. 한도 조정이나 원인 확인을 검토한다`)
  }
  if (memory.mem_total && memory.mem_available !== null && memory.mem_available / memory.mem_total < 0.1) out.push("여유 메모리가 전체의 10% 아래다. 상위 컨테이너의 한도와 사용량을 검토한다")
  if (memory.swap_used && memory.swap_used > 0 && (memory.swap_top ?? []).length) {
    const top = memory.swap_top
      .slice(0, 3)
      .map((p: Json) => `${p.name}(${human(p.swap)})`)
      .join(", ")
    out.push(`스왑 ${human(memory.swap_used)} 사용 중. 많이 쓰는 프로세스: ${top}. 재시작이나 한도 변경은 운영 서비스가 끊기므로 사용자가 정한다`)
  }
  return out
}

// 승인 목록에 쓸 [등급, 「태그=이미지ID」 또는 이미지 ID, 고르는 방식]. 유지 등급은 넣지 않는다
export function imageItems(images: Json[]): [string, string, "묶음" | "하나씩"][] {
  return images
    .filter((i) => i.grade !== "유지")
    .flatMap((i) =>
      ((i.tags?.length ? i.tags.map((t: string) => `${t}=${i.id}`) : [i.id]) as string[]).map((item): [string, string, "묶음" | "하나씩"] => [i.grade, item, i.single ? "하나씩" : "묶음"]),
    )
}

// ---------- 실행 차단 ----------

const isErr = (x: any): string | null => (x && typeof x === "object" && !Array.isArray(x) && x.error ? String(x.error) : null)

const NOT_SURVEYED = "조사 결과가 없다"

// 삭제를 돌리면 안 되는 범주와 이유. 설정에 적은 항목은 조사에 있거나, 건너뛴 이유가 있어야 한다
export function blockedOf(survey: Json, target: Pick<Target, "state" | "problems" | "config">): Blocked[] {
  if (target.state === "error") return (target.problems.length ? target.problems : ["설정을 쓰지 못한다"]).map((reason) => ({ category: "설정 파일", reason }))
  const out: Blocked[] = []
  if (!(survey.tools ?? []).includes("flock")) out.push({ category: "잠금", reason: "서버에 util-linux 의 flock 과 timeout 이 없다. 정리가 겹치는 것을 막지 못해 조사만 한다" })
  const cfg = target.config
  if (target.state !== "ok" || !cfg) return out
  const skipped = new Set<string>((survey.skipped ?? []).map((s: Json) => s.section))
  const add = (category: string, reason: string | null) => {
    if (reason) out.push({ category, reason })
  }
  const need = (category: string, value: any, wanted = true) => add(category, isErr(value) ?? (value || !wanted || skipped.has(category) ? null : NOT_SURVEYED))
  add("Docker 이미지", isErr(survey.docker) ?? (survey.docker || skipped.has("Docker") ? null : NOT_SURVEYED))
  need("백업", survey.backups, cfg.backup !== undefined)
  need("휴지통", survey.trash)
  need("경로", survey.paths)
  add("경로", isErr(survey.cache_dirs))
  need("대화 기록", survey.sessions)
  need("git 저장소", survey.git, cfg.repos !== undefined)
  for (const r of survey.git?.repos ?? []) add(`git 저장소 ${r.path}`, r.error ?? null)
  const h = survey.hermes
  need("Hermes 세션", h, cfg.hermes !== undefined)
  add("Hermes 세션", h?.linked_error ?? null)
  for (const p of h?.profiles ?? []) add(`Hermes 세션 ${p.profile}`, p.error ?? null)
  return out
}

// ---------- 보고 ----------

// 설정의 잠금으로 배포와 겹치지 않는지. 잠금 파일이 없으면 경로가 틀렸을 수 있다
const locksDeploy = (survey: Json, cfg: Json): boolean => Boolean(cfg.lock) && !survey.lock_missing

// 이름을 풀지 못한 설정 가운데 이 이미지일 수 있는 것. 변수 앞에 적힌 글자가 이미지 이름의 앞부분과 같으면 그럴 수 있다.
// 변수로 시작하는 이름은 어느 이미지나 될 수 있다. content_tags 가 정하는 이름인지는 설정만 보고 알 수 없다
function unresolvedFor(image: Json, unresolved: string[]): string[] {
  const names = [...(image.tags ?? []), ...(image.repos ?? []).map((r: string) => `${r}:`)].map(canonical)
  return unresolved.filter((ref) => {
    const head = canonical(ref.slice(0, ref.indexOf("$")))
    if (!head) return true
    // digest 로 적은 이미지는 태그가 달라도 같은 저장소의 것이면 그 이미지일 수 있다
    const repo = ref.includes("@") ? parseRef(head.split("@")[0])[0] : head
    return names.some((n) => n.startsWith(repo === head ? head : `${repo}:`))
  })
}

// 이미지 하나의 등급. 설정의 소유 규칙이 먼저고, 설정이 가리키는 이미지를 아는 서버는 그 규칙, 모르는 서버는 공통 규칙이다
function gradeImage(image: Json, survey: Json, cfg: Json, own: string[]): Grade & { owner?: string; single?: boolean } {
  const owned = cfg.owned_images ?? []
  const containerd = survey.docker.containerd !== false
  if (image.configured === "unknown") return { grade: "유지", reason: "설정이 가리키는 이미지인지 확인하지 못했다(서버에 Node 가 없다)" }
  if (!cfg.configured_images) return ownerOf(image, owned) ? imageGrade(image, owned) : commonImageGrade(image, survey.now, containerd, own)
  const grade = imageGrade(image, owned, containerd, own)
  if (grade.grade === "유지") return grade
  // 배포 잠금을 모르는 서버에서는 배포가 막 받은 이미지를 남긴다
  if (!locksDeploy(survey, cfg) && isRecent(image, survey.now)) return RECENT
  const unresolved = unresolvedFor(image, survey.docker.unresolved_refs ?? [])
  if (unresolved.length) return { ...grade, reason: `${grade.reason}. 설정에서 이름을 풀지 못한 이미지가 있어(${unresolved.join(", ")}) 그것인지 확인한다`, single: true }
  return canPullAgain(image, containerd, own) ? grade : { ...grade, single: true }
}

export const TRASH = "~/.local/share/Trash"
export const TOOL_CACHES: [string, string][] = [
  ["npm", "~/.npm"],
  ["pnpm", "~/.local/share/pnpm"],
]
// 도구의 정리 명령이 실제로 비우는 폴더(server_survey.ts 의 cachePlaces). 읽지 못했으면 이유다
export type CachePlaces = { places: string[] } | { error: string }
export const unreadCache = (tool: string, why: string): string => `${tool} 캐시가 실제로 어느 폴더인지 확인하지 못했다(${why})`
// 명령 하나로 통째로 비우거나 항목을 지우는 자리와, 그때 실제로 비워지는 폴더. 안쪽 폴더만 다른 곳의 링크일 수 있다
export const WHOLE: Record<string, string[]> = {
  [TRASH]: [TRASH, `${TRASH}/files`, `${TRASH}/info`],
  "~/.npm": ["~/.npm", "~/.npm/_cacache"],
  "~/.local/share/pnpm": ["~/.local/share/pnpm", "~/.local/share/pnpm/store"],
  "/var/cache/apt": ["/var/cache/apt", "/var/cache/apt/archives"],
  "/var/log/journal": ["/var/log/journal", "/run/log/journal"],
}

// `snap remove --revision` 이 지우는 자리. 다른 사용자의 홈에 있는 것도 지운다. 그 자리(homes)를 조사하지 못했으면 홈 전체를 본다
export const snapPlaces = (s: Json): string[] => [
  `/snap/${s.name}/${s.revision}`,
  `/var/snap/${s.name}/${s.revision}`,
  `~/snap/${s.name}/${s.revision}`,
  `/var/lib/snapd/snaps/${s.name}_${s.revision}.snap`,
  ...(s.homes ?? ["/home", "/root"]),
  ...(s.unseen_homes ?? []),
]

const kept = (reason: string): Grade => ({ grade: "유지", reason })

export function classify(survey: Json, target: Pick<Target, "host" | "uid" | "state" | "problems" | "config" | "names">): Json {
  const cfg = target.config ?? {}
  const owned: Json[] = cfg.owned_paths ?? []
  const home: string = survey.home ?? ""
  const reals: RealPaths = survey.real_paths ?? {}
  // 통째로 비우거나 지우는 자리를 남기는 이유. 지워도 되면 null
  const keepOf = (...places: string[]): string | null => keepReason(places, owned, home, true, reals, survey.owned_links)
  // root 바로 아래의 폴더를 남기는 이유. root 가 다른 곳의 링크면 폴더가 실제로 있는 자리는 그쪽이다
  const keepIn = (root: string, name: string): string | null => {
    const path = `${root}/${name}`
    const real = reals[root] && `${reals[root]}/${name}`
    return keepReason([path], owned, home, false, real === undefined ? reals : { ...reals, [path]: real }, survey.owned_links)
  }
  const lastPrune: number | null = survey.last_daily_prune ?? null
  const blocked = blockedOf(survey, target)
  const docker = survey.docker ?? {}
  const images = (docker.unused_images ?? []).map((i: Json) => ({ ...i, ...gradeImage(i, survey, cfg, target.names) }))
  const backups = (survey.backups?.rows ?? []).map((r: Json) => {
    const keep = r.kept ?? keepOf(`${survey.backups.root}/${r.label}`)
    const grade = keep ? kept(keep) : r.misread ? kept(`보관 규칙 표에 \`${r.label}\` 로 적혀 있어 규칙을 읽지 못했다. \`${r.label}/\` 로 고친다`) : backupGrade(r.rule)
    return { ...r, ...grade, over: keep || r.misread ? grade.reason : (null as string | null) }
  })
  for (const b of backups) if (b.grade === "유지" && b.over === null) b.over = backupOverRetention(b, lastPrune)
  // 같은 경로가 기본 목록과 owned_paths 에 모두 있으면 소유한 줄만 남긴다
  const rows: Json[] = Array.isArray(survey.paths) ? survey.paths : []
  const ownedRows = new Set(rows.filter((p) => p.owner).map((p) => plainPath(p.path, home)))
  const paths = rows
    .filter((p) => p.owner || !ownedRows.has(plainPath(p.path, home)))
    .map((p) => {
      const tool = TOOL_CACHES.find(([, path]) => path === p.path)?.[0]
      const hasTool = tool !== undefined && (survey.tools ?? []).includes(tool)
      // 도구가 실제로 비우는 폴더. 설정으로 옮겼으면 p.path 와 다르다. 모르면 무엇이 비워질지 몰라 남긴다
      const real: CachePlaces = hasTool ? (survey.tool_caches?.[tool] ?? { error: NOT_SURVEYED }) : { places: [] }
      const keep = !p.owner && WHOLE[p.path] ? (keepOf(...WHOLE[p.path], ...("places" in real ? real.places : [])) ?? ("error" in real ? unreadCache(tool!, real.error) : null)) : null
      const graded: Json = { ...p, ...(keep ? kept(keep) : pathGrade({ ...p, owner: p.owner ?? pathOwner(p.path, owned, home, false, reals, survey.owned_links) })) }
      if (tool && graded.command && !hasTool) return { ...graded, command: undefined, reason: `${graded.reason}. ${tool} 명령을 찾지 못해 건너뛴다` }
      // 막힌 서버에는 직접 돌릴 정리 명령을 보이지 않는다
      return blocked.length ? { ...graded, command: undefined } : graded
    })
  const homeDirs = (Array.isArray(survey.home_dirs?.rows) ? survey.home_dirs.rows : []).map((d: Json) => {
    const keep = keepIn("~", d.name)
    return { ...d, ...(keep ? kept(keep) : homeDirGrade(d)) }
  })
  // 옮긴 시각을 모르면 같은 이름의 다른 파일로 바뀌었는지 삭제 직전에 확인하지 못한다
  const trashKeep = keepOf(...WHOLE[TRASH])
  const trash = (Array.isArray(survey.trash) ? survey.trash : []).map((t: Json) => ({
    ...t,
    keep: trashKeep ? trashKeep : t.moved ? null : "옮긴 시각을 몰라 지우지 않는다",
  }))
  const sudo: string[] = []
  for (const p of paths) if (p.sudo && p.command) sudo.push(sudoCommand(target, p.command))
  if (survey.journal && typeof survey.journal === "string" && !keepOf(...WHOLE["/var/log/journal"])) sudo.push(sudoCommand(target, "journalctl --vacuum-size=1G"))
  for (const s of Array.isArray(survey.snaps) ? survey.snaps : [])
    if (/^[a-z0-9_-]+$/.test(s.name) && /^x?\d+$/.test(s.revision) && !keepOf(...snapPlaces(s))) sudo.push(sudoCommand(target, `snap remove ${s.name} --revision=${s.revision}`))
  const repos = (survey.git?.repos ?? []).map((r: Json) => {
    const patterns: RegExp[] = (r.build_worktrees ?? []).map((p: string) => globRe(p.startsWith("~/") ? `${survey.home}/${p.slice(2)}` : p))
    const build = (r.worktrees ?? []).filter((w: Json) => patterns.some((re) => re.test(w.path)))
    // git 이 아니라 설정이 소유한 워크트리다. 삭제 스크립트도 조사 파일의 이 분류를 본다
    const worktrees = (r.worktrees ?? []).map((w: Json) => {
      const keep = keepReason([w.path], owned, home, true, w.real === undefined ? reals : { ...reals, [w.path]: w.real }, survey.owned_links)
      return keep ? { ...w, class: `유지(${keep})` } : w
    })
    return { ...r, ...(r.worktrees ? { worktrees } : {}), build_worktrees_found: build.map((w: Json) => w.path) }
  })
  const cacheDirs = (Array.isArray(survey.cache_dirs) ? survey.cache_dirs : []).map((d: Json) => ({ ...d, keep: keepIn("~/.cache", d.name) }))
  const hermes = survey.hermes ? hermesCandidates(survey.hermes, survey.now) : { candidates: [] }
  return {
    blocked,
    images,
    image_over: imageOverRetention(docker.unused_images ?? [], cfg.owned_images ?? [], lastPrune),
    backups,
    to_table: backups.filter((b: Json) => b.rule === null && b.grade !== "유지").map((b: Json) => b.label),
    paths,
    // 조사는 서버에 있는 경로만 낸다. 적힌 경로가 거기 없으면 지키려던 곳이 아닐 수 있다
    owned_missing: Array.isArray(survey.paths) ? owned.map((o) => o.path).filter((path) => !rows.some((p) => p.owner && p.path === path)) : [],
    owned_unsure: unsurePaths(owned, survey.owned_links),
    home_dirs: homeDirs,
    cache_dirs: cacheDirs,
    trash,
    // 막힌 서버에는 직접 돌릴 정리 명령도 보이지 않는다
    sudo: blocked.length ? [] : sudo,
    repos,
    hermes,
    memory: memorySuggestions(survey.memory),
  }
}

const REMOVABLE = new Set(["제거 후보", "제거 후보(PR 머지됨)", "기록만 남음"])

// 승인 파일의 내용. 막혔으면 후보가 하나도 없다
export function clearanceOf(survey: Json, target: Pick<Target, "identity" | "config">, c: Json, files: { git: string | null; orphans: string | null }): Clearance {
  const cfg = target.config ?? {}
  const base = { survey_now: survey.now, target_digest: survey.target_digest, identity: target.identity, blocked: c.blocked }
  const open = !c.blocked.length
  const list = <T>(items: T[]): T[] => (open ? items : [])
  return {
    ...base,
    images: list(imageItems(c.images).map(([, item]) => item)),
    image_grace_sec: cfg.configured_images && locksDeploy(survey, cfg) ? 0 : RECENT_SEC,
    trash: list(c.trash.filter((t: Json) => !t.keep).map((t: Json) => ({ name: t.name, moved: t.moved }))),
    caches: list(TOOL_CACHES.filter(([, path]) => c.paths.some((p: Json) => p.path === path && p.command)).map(([tool]) => tool)),
    backups: list(c.backups.filter((b: Json) => b.grade !== "유지").map((b: Json) => ({ label: b.label, entries: b.entries.map((e: Json) => [e.name, e.mark]) }))),
    worktrees: list(c.repos.filter((r: Json) => !r.survey_only && !r.error).flatMap((r: Json) => (r.worktrees ?? []).filter((w: Json) => REMOVABLE.has(w.class)).map((w: Json) => w.path))),
    hermes: list("candidates" in c.hermes ? c.hermes.candidates.map((h: HermesCandidate) => `${h.profile}:${h.root}`) : []),
    git_digest: open && files.git !== null ? digest(files.git) : null,
    orphans_digest: open && files.orphans !== null ? digest(files.orphans) : null,
  }
}

// 디스크 전체의 큰 폴더. 보이기만 하고 후보로 내지 않는다
function diskReport(disks: any): string[] {
  if (!Array.isArray(disks)) return [disks?.error ? `읽지 못함: ${disks.error}` : "재지 않았다"]
  const out: string[] = []
  for (const d of disks) {
    out.push(`### ${d.mount} (여유 ${human(d.disk_free)} / ${human(d.disk_total)})`)
    if (d.error) out.push(`일부만 쟀다: ${d.error}`)
    for (const dir of d.dirs) out.push(`- ${dir.path}: ${human(dir.size)}`)
    if (!d.dirs.length) out.push("- 없음")
    if (d.denied_count) out.push(`권한이 없어 재지 못한 곳 ${d.denied_count}개: ${d.denied.join(", ")}${d.denied_count > d.denied.length ? " 등" : ""}`)
  }
  return out
}

export function report(survey: Json, target: Pick<Target, "label" | "state" | "config" | "config_path">, c: Json): string {
  const cfg = target.config ?? {}
  const out: string[] = []
  const err = (x: any) => (x && typeof x === "object" && !Array.isArray(x) && x.error ? x.error : null)
  const mem = survey.memory ?? {}
  if (c.blocked.length) {
    out.push("## 실행 차단 (이 서버는 아무것도 지우지 않는다)")
    for (const b of c.blocked) out.push(`- ${b.category}: ${b.reason}`)
    out.push("")
  }
  out.push(`## 대상 ${target.label}`)
  out.push(target.state === "ok" ? `설정: ${target.config_path}` : target.state === "error" ? "설정: 쓰지 못함. 조사 결과만 보인다" : "설정: 없음. 어느 서버에나 있는 것만 정리 후보로 낸다")
  if ((survey.skipped ?? []).length) {
    out.push("\n## 건너뛴 항목")
    for (const s of survey.skipped) out.push(`- ${s.section}: ${s.reason}`)
  }
  const more = OPTIONAL_ITEMS.filter(([key]) => cfg[key] === undefined)
  if (target.state === "none" && more.length) {
    out.push("\n## 설정에 적으면 더 정리할 수 있는 것 (한 번만 알린다)")
    for (const [key, what] of more) out.push(`- ${key}: ${what}`)
  }
  out.push("\n## 정리 전 수치")
  out.push(
    `디스크 여유 ${human(survey.host?.disk_free)} / ${human(survey.host?.disk_total)}, 메모리 available ${human(mem.mem_available)} / ${human(mem.mem_total)}, 스왑 사용 ${human(mem.swap_used)} / ${human(mem.swap_total)}`,
  )
  for (const row of survey.docker?.summary ?? []) out.push(`Docker ${row.Type}: ${row.Size} (회수 가능 ${row.Reclaimable})`)
  // 정리 뒤 여유가 예상과 다를 때 원인을 찾도록 홈 아래 큰 폴더를 남긴다
  if (c.home_dirs.length)
    out.push(
      `홈 아래 큰 폴더: ${c.home_dirs
        .slice(0, 5)
        .map((d: Json) => `~/${d.name} ${human(d.size)}`)
        .join(", ")}`,
    )

  out.push("\n## 메모리와 스왑 (진단만)")
  if (err(mem)) out.push(`읽지 못함: ${err(mem)}`)
  else {
    out.push(`여유 메모리 ${human(mem.mem_available)}, 스왑 사용 ${human(mem.swap_used)}`)
    if (mem.containers_error) out.push(`컨테이너: ${mem.containers_error}`)
    out.push("| 컨테이너 | 사용 | 한도 | 메모리+스왑 한도 |")
    out.push("| --- | --- | --- | --- |")
    for (const ct of mem.containers ?? [])
      out.push(`| ${ct.name} | ${human(ct.usage)} | ${ct.limit ? human(ct.limit) : "없음"} | ${ct.swap_limit && ct.swap_limit > 0 ? human(ct.swap_limit) : "없음"} |`)
    out.push("스왑을 많이 쓰는 프로세스:")
    for (const p of mem.swap_top ?? []) out.push(`- ${p.pid} ${p.name}: ${human(p.swap)}`)
    if (!(mem.swap_top ?? []).length) out.push("- 없음")
  }
  out.push("제안(스킬은 재시작이나 한도 변경을 하지 않는다):")
  for (const s of c.memory) out.push(`- ${s}`)
  if (!c.memory.length) out.push("- 없음")

  out.push("\n## 디스크 전체의 큰 폴더 (크기만 보인다. 안쪽 폴더의 크기는 바깥 폴더에도 들어 있다)")
  out.push(...diskReport(survey.disks))

  out.push("\n## Docker 이미지 (컨테이너가 쓰지 않는 것. 크기는 공유 layer 를 겹쳐 센 값이다)")
  if (err(survey.docker)) out.push(`읽지 못함: ${err(survey.docker)}`)
  else if (!survey.docker) out.push("건너뜀")
  else {
    out.push(`dangling volume ${survey.docker.dangling_volumes ?? "읽지 못함"}${survey.docker.dangling_volumes === null ? "" : "개"}`)
    out.push("| 등급 | 이미지 | 이름 | 만든 날 | 크기 | 고르기 | 이유 |")
    out.push("| --- | --- | --- | --- | --- | --- | --- |")
    for (const i of c.images)
      out.push(
        `| ${i.grade} | ${String(i.id).slice(7, 19)} | ${(i.tags.length ? i.tags : i.repos).join(", ") || "<none>"} | ${String(i.created).slice(0, 10)} | ${human(i.size)} | ${i.grade === "유지" ? "-" : i.single ? "하나씩" : "묶음"} | ${i.reason} |`,
      )
    for (const o of c.image_over) out.push(`규칙보다 많음: ${o.pattern} ${o.count}개(규칙 ${o.keep}개) → ${o.verdict}`)
  }

  // 설정이 있는 서버에서만 보는 절
  if (survey.backups) reportBackups(out, survey, c)

  out.push("\n## 경로")
  if (err(survey.paths)) out.push(`읽지 못함: ${err(survey.paths)}`)
  for (const p of c.paths)
    out.push(`- [${p.grade}${p.sudo ? ", sudo" : ""}] ${p.path}: ${human(p.size)}${p.complete ? "" : " (권한 없는 곳 제외)"}. ${p.reason}${p.command && !p.sudo ? `. 명령: ${p.command}` : ""}`)
  for (const path of c.owned_missing) out.push(`- 지킬 경로가 서버에 없다: ${path}. 설정의 owned_paths 에 오타가 있는지, 볼 권한이 없거나 한글의 저장 방식(NFC, NFD)이 다른지 확인한다`)
  for (const path of c.owned_unsure)
    out.push(
      `- 지킬 경로가 어디를 거치는지 확인하지 못했다: ${path}. 통째로 비우거나 지우는 자리를 모두 남긴다. 링크가 서로를 가리키거나 UTF-8 이 아닌 이름을 가리키면 고치고, 볼 권한이 없으면 볼 수 있는 상위 폴더까지만 적는다. 서버에 Node 24 이상이 없으면 링크 대신 실제 경로를 적는다. 모두 아니면 다시 조사한다`,
    )
  if (target.config) reportConfigPaths(out, survey, c)
  out.push("\n## 휴지통 (확인 필요, 오늘 옮긴 것은 권하지 않는다)")
  for (const t of c.trash) out.push(`- ${t.name}: ${human(t.size)}, 옮긴 시각 ${t.moved || "모름"}${t.keep ? `. ${t.keep}` : ""}`)
  if (err(survey.trash_unlisted)) out.push(`- 고를 수 없는 항목이 있는지 확인하지 못했다: ${err(survey.trash_unlisted)}`)
  else if (survey.trash_unlisted) out.push(`- 옮긴 기록(.trashinfo)이 없거나 이름을 읽지 못해 고를 수 없는 항목 ${survey.trash_unlisted}개. 지우려면 직접 확인한다`)
  else if (!c.trash.length) out.push("- 없음")
  out.push(`\n## journal\n${typeof survey.journal === "string" ? survey.journal : survey.journal === undefined ? "건너뜀" : "읽지 못함"}`)
  if (target.config) {
    out.push("\n## snap 이전 리비전")
    for (const s of Array.isArray(survey.snaps) ? survey.snaps : []) out.push(`- ${s.name} ${s.revision}: ${human(s.size)}`)
  }
  out.push("\n## 관리자 권한이 필요한 정리 (스킬이 돌리지 않는다. 사용자 터미널에서 돌린다)")
  for (const s of c.sudo) out.push(`- ${s}`)
  if (!c.sudo.length) out.push("- 없음")

  if (survey.git) reportGit(out, survey, c)
  if (survey.sessions) reportSessions(out, survey.sessions)
  if (survey.hermes) reportHermes(out, survey, c)
  return out.join("\n")
}

function reportConfigPaths(out: string[], survey: Json, c: Json): void {
  const err = isErr
  out.push("\n## 홈 아래 큰 폴더 (확인 필요. sudo 없이 잰 크기다)")
  if (err(survey.home_dirs)) out.push(`읽지 못함: ${err(survey.home_dirs)}`)
  else if (survey.home_dirs && !survey.home_dirs.complete) out.push("읽지 못한 곳이 있어 실제보다 작을 수 있다")
  for (const d of c.home_dirs) out.push(`- [${d.grade}${d.copy ? ", 사본" : ""}] ~/${d.name}: ${human(d.size)}. ${d.reason}`)
  if (!c.home_dirs.length && !err(survey.home_dirs)) out.push("- 없음")
  out.push("\n## ~/.cache 하위 (확인 필요)")
  for (const d of c.cache_dirs.slice(0, 15)) out.push(`- ${d.keep ? "[유지] " : ""}${d.name}: ${human(d.size)}${d.keep ? `. ${d.keep}` : ""}`)
}

function reportGit(out: string[], survey: Json, c: Json): void {
  const err = isErr
  out.push("\n## git 저장소")
  if (err(survey.git)) out.push(`읽지 못함: ${err(survey.git)}`)
  else out.push(`워크트리 사용 확인: ${survey.git.cwd_check}`)
  for (const r of c.repos) {
    out.push(`### ${r.path}${r.survey_only ? " (조사만. 승인 후보에 넣지 않는다)" : ""}${r.ops ? " (운영 checkout. 지울 때 잠금을 잡는다)" : ""}`)
    if (r.error) {
      out.push(`읽지 못함: ${r.error}`)
      continue
    }
    out.push(`fetch: ${r.fetch}, 기준 ${r.base}`)
    for (const w of r.worktrees ?? [])
      out.push(`  [워크트리 ${w.class}] ${w.path}  브랜치=${w.branch} 변경=${w.dirty} 사용중=${w.in_use} 경과=${w.age_days}일${w.pr_state === "error" ? " gh확인실패" : ""}`)
    for (const b of r.branches ?? []) out.push(`  [브랜치 ${b.class}] ${b.name}${b.pr_state === "error" ? " gh확인실패" : ""}`)
    if (r.build_worktrees_found.length)
      out.push(`  원인 수정 제안: 빌드 스크립트가 남긴 워크트리 ${r.build_worktrees_found.length}개(${r.build_worktrees_found.join(", ")}). 만든 스크립트가 끝날 때 지우게 고친다`)
  }
}

function reportSessions(out: string[], s: Json): void {
  const err = isErr
  out.push("\n## Claude·Codex 대화 기록")
  if (err(s)) out.push(`읽지 못함: ${err(s)}`)
  else {
    const old = (s.agents ?? []).filter((a: Json) => a.old)
    out.push(`오래 떠 있는 에이전트 프로세스: ${old.length ? old.map((a: Json) => `${a.pid}(${a.hours}h, ${a.cwd})`).join(", ") : "없음"}`)
    if (!(s.logs ?? []).length) out.push(`대화 기록 (오래된 기준 ${s.log_age_days}일): 없음`)
    for (const l of s.logs ?? []) out.push(`${l.dir}: ${human(l.total)} 중 오래된 것 ${human(l.older_than_days)}`)
    const orphans = s.orphans?.orphans ?? []
    out.push(`워크트리가 사라진 대화 기록: ${orphans.length ? `${orphans.length}개 ${human(orphans.reduce((n: number, o: Json) => n + o.size_bytes, 0))}` : "없음"}`)
  }
}

function reportHermes(out: string[], survey: Json, c: Json): void {
  out.push(`\n## Hermes 세션 (${HERMES_DAYS}일 지났고 assistant 대화에 연결되지 않은 트리의 루트. 확인 필요)`)
  if ("error" in c.hermes) out.push(`후보를 내지 않음: ${c.hermes.error}`)
  else {
    for (const p of survey.hermes.profiles ?? []) if (p.error) out.push(`${p.profile}: ${p.error}`)
    for (const [source, items] of hermesBySource(c.hermes.candidates)) {
      const chat = CHAT_SOURCES.has(source)
      out.push(`### 출처 ${source}: 루트 ${items.length}개, 세션 ${items.reduce((n, h) => n + h.sessions, 0)}개${chat ? " (사람이 다시 이어 쓸 수 있다. 권장 묶음에서 뺀다)" : " (권장 묶음)"}`)
      for (const h of items.slice(0, 10)) out.push(`- ${h.profile}:${h.root}  마지막 활동=${new Date(h.activity * 1000).toISOString().slice(0, 10)} 세션 ${h.sessions}개`)
      if (items.length > 10) out.push(`- 외 ${items.length - 10}개(전체는 --hermes-out 파일)`)
    }
    if (!c.hermes.candidates.length) out.push("- 없음")
  }
}

function reportBackups(out: string[], survey: Json, c: Json): void {
  const err = isErr
  out.push(`\n## 백업 루트 ${survey.backups.root ?? ""}`)
  if (err(survey.backups)) out.push(`읽지 못함: ${err(survey.backups)}`)
  else if (survey.backups.refused) out.push(`백업은 지우지 않는다. ${survey.backups.refused}`)
  else {
    if (!survey.backups.rules_found) out.push("설정에 보관 규칙 표가 없어 모든 용도를 하나씩 묻는다")
    out.push("| 등급 | 용도 | 항목 | 크기 | 「백업」 표의 보관 | 판정 |")
    out.push("| --- | --- | --- | --- | --- | --- |")
    for (const b of c.backups)
      out.push(
        `| ${b.grade} | ${b.label} | ${b.entries.length} | ${human(b.size)}${b.complete ? "" : " (일부)"} | ${b.rule ?? "표에 없음"} | ${b.over ?? (b.keep ? `최신 ${b.keep}개를 남긴다: --keep ${b.keep}` : "")} |`,
      )
  }
  out.push("표에 올릴 용도(지울지와 함께 표에 올릴지 묻는다):")
  for (const t of c.to_table) out.push(`- ${t}`)
  if (!c.to_table.length) out.push("- 없음")
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        target: { type: "string" },
        "json-out": { type: "string" },
        "git-out": { type: "string" },
        "orphans-out": { type: "string" },
        "hermes-out": { type: "string" },
        "images-out": { type: "string" },
        "clearance-out": { type: "string" },
      },
    })
  } catch (error) {
    write(2, `${USAGE}${(error as Error).message}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (positionals.length !== 1 || !values.target) {
    write(2, USAGE)
    return 2
  }
  let survey: Json
  let target: Target
  try {
    survey = JSON.parse(readFileSync(positionals[0], "utf8"))
    const loaded = loadTarget(values.target)
    target = loaded.target
    if (survey.target_digest !== loaded.digest) throw new Error("조사 파일이 이 대상 파일로 조사한 것이 아니다. server_survey.ts 부터 다시 돌린다")
  } catch (error) {
    write(2, `입력을 읽지 못했다: ${(error as Error).message}\n`)
    return 2
  }
  const c = classify(survey, target)
  const blocked = c.blocked.length > 0
  if (values["json-out"]) writeFileSync(values["json-out"], `${JSON.stringify(c, null, 2)}\n`)
  const repos = c.repos.filter((r: Json) => !r.survey_only && !r.error).map((r: Json) => ({ repo: r.repo, base: r.base, gh_errors: r.gh_errors, worktrees: r.worktrees, branches: r.branches }))
  const git = values["git-out"] ? `${JSON.stringify(blocked ? [] : repos, null, 2)}\n` : null
  if (git !== null) writeFileSync(values["git-out"]!, git)
  const found = survey.sessions?.orphans
  const orphans = values["orphans-out"] && found ? JSON.stringify(blocked ? { ...found, orphans: [] } : found) : null
  if (orphans !== null) writeFileSync(values["orphans-out"]!, orphans)
  const clearance = clearanceOf(survey, target, c, { git, orphans })
  if (values["images-out"])
    writeFileSync(
      values["images-out"],
      blocked
        ? ""
        : imageItems(c.images)
            .map((row) => `${row.join("\t")}\n`)
            .join(""),
    )
  if (values["hermes-out"])
    writeFileSync(values["hermes-out"], !blocked && "candidates" in c.hermes ? c.hermes.candidates.map((h: HermesCandidate) => `${h.source}\t${h.profile}:${h.root}\n`).join("") : "")
  if (values["clearance-out"]) writeFileSync(values["clearance-out"], `${JSON.stringify(clearance)}\n`)
  write(1, `${report(survey, target, c)}\n`)
  return blocked ? 3 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
