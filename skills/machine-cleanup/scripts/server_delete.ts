#!/usr/bin/env node
// 리눅스 컴퓨터에서 승인받은 정리 후보를 지우는 유일한 입구다. 이 컴퓨터에서 돈다. 기본은 dry-run 이고 --apply 일 때만 지운다.
//
// 사용법:
//   server_delete.ts images    --target TARGET --clearance CLEAR [--apply] TAG=IMAGE_ID...
//   server_delete.ts trash     --target TARGET --clearance CLEAR [--apply] NAME...
//   server_delete.ts cache     --target TARGET --clearance CLEAR [--apply] {npm|pnpm}...
//   server_delete.ts backup    --target TARGET --clearance CLEAR [--keep N] [--apply] LABEL...
//   server_delete.ts worktrees --target TARGET --clearance CLEAR --survey GIT [--apply] PATH...
//   server_delete.ts branches  --target TARGET --clearance CLEAR --survey GIT [--only merged|pr-merged]... [--branch REPO:NAME]... [--apply]
//   server_delete.ts sessions  --target TARGET --clearance CLEAR --survey ORPHANS --older-than-days N [--apply]
//   server_delete.ts hermes    --target TARGET --clearance CLEAR [--apply] PROFILE:SESSION...
//
// 지우기 전에 확인하는 것. 하나라도 어긋나면 종료 코드 5 로 끝나고 아무것도 지우지 않는다.
//   1. 승인 파일(server_classify.ts --clearance-out)에 실행 차단이 없고, 이 대상 파일로 만든 것이다
//   2. 등록된 설정 파일이 대상 파일을 만들 때와 같다
//   3. 접속한 서버와 사용자가 조사 때와 같다
//   4. 넘긴 항목이 모두 승인 파일에 있다. GIT 과 ORPHANS 는 server_classify.ts 가 쓴 그대로다
//   5. 휴지통과 캐시는 설정의 owned_paths 가 지금도 그 자리를 거치지 않는다. 거치는 자리를 다시 구하지 못해도 어긋난 것이다.
//      캐시는 도구가 답한 실제 폴더도 본다. 그 폴더를 읽지 못하면 owned_paths 가 없어도 비우지 않는다.
//      백업과 워크트리는 remote_delete.ts 가 항목마다 지우기 직전에 본다
//
// 모든 --apply 는 그 서버의 공통 잠금을 잡고 돈다. 정리 두 개가 겹치지 않는다. 설정에 lock 이 있으면 images, backup, worktrees, branches 는
// 그 잠금도 잡아 배포와 겹치지 않는다. 그 파일이 없으면 만들지 않고 공통 잠금만 잡는다. 잠금을 얻지 못하거나 서버에 flock 이 없으면 지우지 않는다.
//
// images  항목마다 지우기 직전에 태그가 조사 때의 이미지를 그대로 가리키는지, 컨테이너가 쓰는지, 그사이 새로 받았는지 다시 본다.
//         다르거나 확인하지 못하면 남긴다. `docker image rm` 만 쓰고 강제 옵션과 `prune -a` 는 쓰지 않는다.
// trash   휴지통의 files/NAME 과 info/NAME.trashinfo 를 함께 지운다. 옮긴 시각이 조사 때와 다르면 남긴다.
// cache   `npm cache clean --force`, `pnpm store prune`.
// 나머지  remote_delete.ts, delete_branches.ts, delete_sessions.ts 를 서버로 보내 돌린다. 항목마다 하는 확인은 그 파일들이 소유한다.
//
// 종료 코드: 0 실패 없음, 1 실패나 없음이 하나라도 있거나 도중에 끊김, 2 사용법 오류, 5 실행 차단, 70 서버의 임시 폴더 실패,
// 75, 76, 77 잠금 실패, 78 다른 서버에 접속함, 255 접속 실패.
// 0 과 1 이 아니면 아무것도 지우지 않았다.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { isMain, write } from "./io.ts"
import { sendScript } from "./remote.ts"
import { TOOL_CACHES, TRASH, unreadCache, WHOLE } from "./server_classify.ts"
import { cachePlaces, realPaths, straightOnly } from "./server_survey.ts"
import { sourcesDigest } from "./server_target.ts"
import { foreignEngine, isConfigured, parseRef, RECENT_SEC, recentPulls, taggedAt } from "./lib/image_refs.ts"
import { keepReason, pathOwner } from "./lib/owned_paths.ts"
import type { Json } from "./lib/server_config.ts"
import { probe } from "./lib/server_probe.ts"
import { type Clearance, digest, hasNode, loadTarget, readClearance, type Target } from "./lib/server_state.ts"
import { DEPLOY_LOCK_ENV, type Lock, openSession, type Session, SessionError, SSH_FAILED } from "./lib/session.ts"

export const BLOCKED = 5

const KINDS = ["images", "trash", "cache", "backup", "worktrees", "branches", "sessions", "hermes"] as const
type Kind = (typeof KINDS)[number]
// 배포가 만들고 쓰는 것. 설정의 잠금도 잡는다
const OPS = new Set<Kind>(["images", "backup", "worktrees", "branches"])
const ITEMLESS = new Set<Kind>(["branches", "sessions"])

const USAGE = `usage: server_delete.ts {${KINDS.join("|")}} --target TARGET --clearance CLEAR [--survey FILE] [--keep N] [--older-than-days N] [--only CLASS]... [--branch REPO:NAME]... [--apply] ITEM...\n`

class Stop extends Error {}

// ---------- 이미지 ----------

const KEPT = ["referenced in multiple repositories", "image is being used by", "is using its referenced image"]
export const keptReason = (stderr: string): string | null => KEPT.find((k) => stderr.includes(k)) ?? null
export const FULL_ID = /^sha256:[0-9a-f]{64}$/

// 승인 항목 `태그=이미지ID` 나 `sha256:...`(ID 자체)를 [넘길 이름, 기대하는 ID] 로 나눈다. 꼴이 아니면 null
export function parseImageItem(item: string): [string, string] | null {
  if (FULL_ID.test(item)) return [item, item]
  const eq = item.lastIndexOf("=")
  if (eq <= 0) return null
  const ref = item.slice(0, eq)
  const id = item.slice(eq + 1)
  return FULL_ID.test(id) && !ref.startsWith("-") && parseRef(ref)[0] !== "" ? [ref, id] : null
}

// 지금 컨테이너가 쓰는 이미지 ID. 하나라도 읽지 못하면 null 이다(빈 목록으로 다루지 않는다)
export async function usedImages(s: Session): Promise<Set<string> | null> {
  const ps = await s.text(["docker", "ps", "-aq", "--no-trunc"])
  if (ps === null) return null
  const ids = ps.split(/\s+/).filter(Boolean)
  if (!ids.length) return new Set()
  const inspect = await s.text(["docker", "inspect", "--format", "{{.Image}}", ...ids])
  return inspect === null ? null : new Set(inspect.split(/\s+/).filter(Boolean))
}

type Image = { id: string; created: string; lastTag: string; tags: string[]; digests: string[] }

// 그사이 새로 받았거나 태그를 붙였으면 이유. 확인하지 못해도 이유를 돌려준다
async function freshReason(s: Session, image: Image, graceSec: number): Promise<string | null> {
  if (!graceSec) return null
  const now = Number(await s.text(["date", "+%s"]))
  if (!now) return "서버의 시각을 읽지 못함"
  const pulls = await recentPulls(s, now)
  if (pulls === null) return "그사이 새로 받았는지 확인하지 못함"
  const tagged = taggedAt(image.lastTag, image.id, [...image.tags, ...image.digests], pulls)
  const created = Date.parse(image.created) / 1000 || 0
  return Math.max(tagged ?? 0, created) > now - graceSec ? `받거나 만든 지 ${graceSec / 3600}시간이 안 됐다` : null
}

// 받은 지 얼마 안 된 이미지를 남길 시간. 승인 파일이 0 이어도 지금 배포 잠금을 잡지 못했으면 배포가 곧 쓸 이미지를 받고 있을 수 있다.
// --apply 는 이 연결이 실제로 잡은 잠금을, dry-run 은 잠금 파일이 있는지를 본다
async function graceNow(s: Session, clearance: Clearance, target: Target, apply: boolean): Promise<number> {
  if (clearance.image_grace_sec) return clearance.image_grace_sec
  const path = target.config?.lock as string | undefined
  if (!path) return RECENT_SEC
  const held = apply
    ? (await s.text(["sh", "-c", `printf %s "$${DEPLOY_LOCK_ENV}"`])) === "1"
    : (await s.run(["test", "-e", path.startsWith("~/") ? `${target.home}/${path.slice(2)}` : path])).code === 0
  return held ? 0 : RECENT_SEC
}

// 조사 가운데 한 부분만 지우기 직전에 다시 읽는다. 읽지 못하면 null
function surveyAgain(target: Target, only: "--only-images" | "--only-owned"): Json | null {
  if (!hasNode(target)) return null
  const dir = mkdtempSync(join(tmpdir(), "mc-again-"))
  try {
    const config = join(dir, "config.json")
    writeFileSync(config, JSON.stringify(target.config))
    const done = sendScript({ where: target, inputs: [config], script: "remote_survey.ts", args: ["--config", config, only], capture: true })
    return done.code === 0 ? JSON.parse(done.stdout.toString("utf8")) : null
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 배포가 그사이 바꿨을 수 있어, 설정이 가리키는 이미지를 다시 읽는다. 읽지 못하면 null
function currentRefs(target: Target): string[] | null {
  const refs = surveyAgain(target, "--only-images")?.configured_refs?.refs
  return Array.isArray(refs) ? refs : null
}

// 조사 뒤에 링크가 바뀌어 지킬 경로가 지울 자리를 거치게 됐으면 그 이유. 거치는 자리를 다시 구하지 못해도 이유를 돌려준다
async function ownedNow(s: Session, target: Target, places: string[]): Promise<string | null> {
  const owned: Json[] = target.config?.owned_paths ?? []
  if (!owned.length) return null
  const reals = await realPaths(s, target, [], places)
  const links = hasNode(target) ? surveyAgain(target, "--only-owned")?.owned_links : straightOnly(target, reals)
  for (const place of places) {
    const owner = pathOwner(place, owned, target.home, true, reals, links)
    if (owner !== null) return `${owner} 가 소유한다(owned_paths): ${place}`
  }
  return keepReason(places, owned, target.home, true, reals, links)
}

// 고른 도구의 정리 명령이 지금 비울 폴더. 조사 뒤에 캐시 위치를 옮겼을 수 있다. 하나라도 읽지 못하면 그 이유
async function cachesNow(s: Session, tools: string[]): Promise<{ places: string[] } | { error: string }> {
  const places: string[] = []
  for (const [tool, path] of TOOL_CACHES.filter(([name]) => tools.includes(name))) {
    const found = await cachePlaces((argv) => s.run(argv), tool)
    if ("error" in found) return { error: unreadCache(tool, found.error) }
    places.push(...WHOLE[path], ...found.places)
  }
  return { places }
}

async function images(s: Session, items: string[], apply: boolean, graceSec: number, refs: string[]): Promise<number> {
  const count = { removed: 0, kept: 0, failed: 0, missing: 0 }
  const keep = (ref: string, reason: string) => {
    write(1, `남김 ${ref}: ${reason}\n`)
    count.kept += 1
  }
  for (const item of items) {
    const [ref, expected] = parseImageItem(item)!
    // 항목마다 지우기 직전에 다시 본다. 앞 항목을 지우는 동안 작업이 컨테이너를 띄웠을 수 있다
    const found = await s.run([
      "docker",
      "image",
      "inspect",
      "--format",
      '{{json .Id}} {{json .Created}} {{with .Metadata}}{{json .LastTagTime}}{{else}}""{{end}} {{json .RepoTags}} {{json .RepoDigests}}',
      ref,
    ])
    if (found.failure) throw new Stop(found.message)
    if (found.code !== 0) {
      write(2, `없음 ${ref}: ${found.stderr.trim()}\n`)
      count.missing += 1
      continue
    }
    let image: Image
    try {
      const [id, created, lastTag, tags, digests] = JSON.parse(`[${found.stdout.trim().split(" ").join(",")}]`)
      if (!FULL_ID.test(id)) throw new Error("이미지 ID 가 없다")
      image = { id, created, lastTag, tags: tags ?? [], digests: digests ?? [] }
    } catch {
      keep(ref, "지금 이미지 정보를 읽지 못함")
      continue
    }
    if (image.id !== expected) {
      keep(ref, `조사 뒤 다른 이미지를 가리킨다(조사 ${expected.slice(7, 19)}, 지금 ${String(image.id).slice(7, 19)})`)
      continue
    }
    if (isConfigured(image.tags, image.digests, refs)) {
      keep(ref, "지금 설정이 가리킨다")
      continue
    }
    const fresh = await freshReason(s, image, graceSec)
    if (fresh) {
      keep(ref, fresh)
      continue
    }
    const used = await usedImages(s)
    if (used === null) {
      keep(ref, "컨테이너가 쓰는 이미지를 읽지 못함")
      continue
    }
    if (used.has(image.id)) {
      keep(ref, "컨테이너가 쓰는 중")
      continue
    }
    const others = image.tags.filter((t) => t !== ref)
    const byId = ref.startsWith("sha256:")
    // ID 로 지우면 docker 가 하나뿐인 태그까지 함께 뗀다. 조사 때 태그가 없던 이미지에 태그가 생겼으면 누가 쓰기 시작한 것이다
    if (byId && image.tags.length) {
      keep(ref, `조사 뒤 이름이 생겼다(${image.tags.join(" ")})`)
      continue
    }
    if (!apply) {
      write(1, others.length ? `태그만 뗌 ${ref}: 이미지는 ${others.join(" ")} 로 남음\n` : `지울 것 ${ref}\n`)
      continue
    }
    const done = await s.run(["docker", "image", "rm", ref], { timeoutSec: 300 })
    if (done.failure) throw new Stop(`${ref} 를 지우는 중에 끊겨 결과를 모른다. ${done.message}`)
    if (done.code === 0) {
      write(1, `지움 ${ref}\n`)
      count.removed += 1
    } else if (keptReason(done.stderr)) keep(ref, `다른 이름이나 컨테이너가 가리킴 ${others.join(" ")}`)
    else {
      write(2, `실패 ${ref}: ${done.stderr.trim()}\n`)
      count.failed += 1
    }
  }
  write(1, `지움 ${count.removed}개, 남김 ${count.kept}개, 실패 ${count.failed}개, 없음 ${count.missing}개${apply ? "" : " (dry-run)"}\n`)
  return count.failed || count.missing ? 1 : 0
}

// ---------- 휴지통과 캐시 ----------

const isTrashName = (name: string): boolean => name !== "" && name !== "." && name !== ".." && !/[/\0]/.test(name)

async function trash(s: Session, names: string[], apply: boolean, clearance: Clearance, target: Target): Promise<number> {
  const base = `${target.home}/.local/share/Trash`
  let bad = 0
  for (const name of names) {
    const info = `${base}/info/${name}.trashinfo`
    const text = await s.run(["cat", info])
    if (text.failure) throw new Stop(text.message)
    if (text.code !== 0) {
      write(2, `없음 ${name}\n`)
      bad += 1
      continue
    }
    const moved = /^DeletionDate=(\S+)/m.exec(text.stdout)?.[1] ?? ""
    if (moved !== clearance.trash.find((t) => t.name === name)!.moved) {
      write(1, `남김 ${name}: 조사 뒤 같은 이름의 다른 파일이 들어왔다\n`)
      continue
    }
    if (!apply) {
      write(1, `지울 것 ${name}\n`)
      continue
    }
    for (const path of [`${base}/files/${name}`, info]) {
      const done = await s.run(["rm", "-rf", "--", path], { timeoutSec: 600 })
      if (done.failure) throw new Stop(`${name} 을 지우는 중에 끊겨 일부만 지워졌을 수 있다. ${done.message}`)
      if (done.code !== 0) {
        write(2, `실패 ${name}: ${done.stderr.trim().split("\n")[0]}\n`)
        bad += 1
        break
      }
      if (path === info) write(1, `지움 ${name}\n`)
    }
  }
  return bad ? 1 : 0
}

const CACHE_COMMANDS: Record<string, string[]> = { npm: ["npm", "cache", "clean", "--force"], pnpm: ["pnpm", "store", "prune"] }

async function cache(s: Session, names: string[], apply: boolean): Promise<number> {
  let bad = 0
  for (const name of names) {
    const argv = CACHE_COMMANDS[name]
    if (!apply) {
      write(1, `돌릴 명령 ${argv.join(" ")}\n`)
      continue
    }
    const done = await s.run(argv, { timeoutSec: 600 })
    if (done.failure) throw new Stop(`${name} 캐시를 지우는 중에 끊겼다. ${done.message}`)
    write(done.code === 0 ? 1 : 2, `${done.code === 0 ? "지움" : "실패"} ${name} 캐시${done.code === 0 ? "" : `: ${done.stderr.trim()}`}\n`)
    if (done.code !== 0) bad += 1
  }
  return bad ? 1 : 0
}

// ---------- 실행 전 확인 ----------

// 승인 파일에 없는 항목. 꼴이 틀린 항목도 넣는다
export function notApproved(kind: Kind, items: string[], c: Clearance): string[] {
  const names = c.trash.map((t) => t.name)
  const ok: Record<Kind, (item: string) => boolean> = {
    images: (i) => c.images.includes(i) && parseImageItem(i) !== null,
    trash: (i) => names.includes(i) && isTrashName(i),
    cache: (i) => c.caches.includes(i) && Object.hasOwn(CACHE_COMMANDS, i),
    backup: (i) => c.backups.some((b) => b.label === i),
    worktrees: (i) => c.worktrees.includes(i),
    hermes: (i) => c.hermes.includes(i),
    branches: () => false,
    sessions: () => false,
  }
  return items.filter((i) => !ok[kind](i))
}

async function sameMachine(session: Session, target: Target): Promise<string | null> {
  const seen = await probe(session)
  if (!seen) return "접속한 서버가 어느 컴퓨터인지 읽지 못했다"
  if (seen.identity !== target.identity) return "조사한 서버와 다른 서버에 접속했다"
  return seen.uid === target.uid && seen.home === target.home ? null : "조사할 때와 다른 사용자로 접속했다"
}

type Values = { target?: string; clearance?: string; survey?: string; keep?: string; "older-than-days"?: string; only?: string[]; branch?: string[]; apply?: boolean }

const number = (value: string | undefined): boolean => value === undefined || /^\d+$/.test(value)

function usageProblem(kind: Kind, v: Values, items: string[]): string | null {
  const only = (name: string, given: boolean, kinds: Kind[]) => (given && !kinds.includes(kind) ? `${name} 은 ${kinds.join(", ")} 에만 쓴다` : null)
  if (!v.target) return "--target 이 필요하다"
  if (ITEMLESS.has(kind) !== (items.length === 0)) return ITEMLESS.has(kind) ? `${kind} 는 항목을 받지 않는다` : "지울 항목이 없다"
  if (["worktrees", "branches", "sessions"].includes(kind) !== (v.survey !== undefined)) return v.survey === undefined ? `${kind} 는 --survey 가 필요하다` : `${kind} 는 --survey 를 받지 않는다`
  if (kind === "sessions" && v["older-than-days"] === undefined) return "sessions 는 --older-than-days 가 필요하다"
  if (!number(v.keep) || v.keep === "0" || !number(v["older-than-days"])) return "--keep 은 1 이상, --older-than-days 는 0 이상의 정수다"
  return (
    only("--keep", v.keep !== undefined, ["backup"]) ??
    only("--older-than-days", v["older-than-days"] !== undefined, ["sessions"]) ??
    only("--only 와 --branch", Boolean(v.only || v.branch), ["branches"])
  )
}

// 서버로 보내 돌릴 스크립트와 인자
function scriptFor(kind: Kind, v: Values, items: string[], files: { config: string; clearance: string }): { script: string; args: string[]; inputs: string[] } {
  const apply = v.apply ? ["--apply"] : []
  const { config, clearance } = files
  if (kind === "branches")
    return { script: "delete_branches.ts", inputs: [v.survey!], args: [v.survey!, ...(v.only ? ["--only", ...v.only] : []), ...(v.branch ?? []).flatMap((b) => ["--branch", b]), ...apply] }
  if (kind === "sessions") return { script: "delete_sessions.ts", inputs: [v.survey!], args: [v.survey!, "--older-than-days", v["older-than-days"]!, ...apply] }
  const common = ["--clearance", clearance, ...apply]
  if (kind === "worktrees") return { script: "remote_delete.ts", inputs: [clearance, config, v.survey!], args: [kind, "--config", config, "--survey", v.survey!, ...common, "--", ...items] }
  return { script: "remote_delete.ts", inputs: [clearance, config], args: [kind, "--config", config, ...(v.keep ? ["--keep", v.keep] : []), ...common, "--", ...items] }
}

export async function main(argv: string[]): Promise<number> {
  const kind = argv[0] as Kind
  let values: Values
  let items: string[]
  try {
    if (!KINDS.includes(kind)) throw new Error("지울 종류를 첫 인자로 넘긴다")
    const parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        target: { type: "string" },
        clearance: { type: "string" },
        survey: { type: "string" },
        keep: { type: "string" },
        "older-than-days": { type: "string" },
        only: { type: "string", multiple: true },
        branch: { type: "string", multiple: true },
        apply: { type: "boolean" },
      },
    })
    values = parsed.values
    items = parsed.positionals
    const problem = usageProblem(kind, values, items)
    if (problem) throw new Error(problem)
  } catch (error) {
    write(2, `${USAGE}${(error as Error).message}\n`)
    return 2
  }
  const refuse = (why: string) => {
    write(2, `실행 차단: ${why}. 아무것도 지우지 않는다\n`)
    return BLOCKED
  }
  let loaded
  try {
    loaded = loadTarget(values.target!)
  } catch (error) {
    return refuse(`대상 파일을 읽지 못했다: ${(error as Error).message}`)
  }
  const { target } = loaded
  const read = readClearance(values.clearance)
  if ("problem" in read) return refuse(read.problem)
  const { clearance } = read
  if (target.state === "error") return refuse(`설정에 문제가 있다(${target.problems.join(" / ")})`)
  if (clearance.target_digest !== loaded.digest || clearance.identity !== target.identity) return refuse("승인 파일이 이 대상 파일로 조사한 것이 아니다")
  if (sourcesDigest(process.env.HOME || homedir(), target.overlay) !== target.sources_digest) return refuse("조사한 뒤 설정 파일이 바뀌었다. server_target.ts 부터 다시 돌린다")
  const extra = notApproved(kind, items, clearance)
  if (extra.length) return refuse(`조사에서 후보로 나오지 않은 항목이다(${extra.join(", ")})`)
  if (values.survey) {
    const wanted = kind === "sessions" ? clearance.orphans_digest : clearance.git_digest
    let text: string
    try {
      text = readFileSync(values.survey, "utf8")
    } catch (error) {
      return refuse(`--survey 를 읽지 못했다: ${(error as Error).message}`)
    }
    if (digest(text) !== wanted) return refuse("--survey 가 server_classify.ts 가 쓴 파일과 다르다")
  }
  const apply = Boolean(values.apply)
  const lock: Lock | undefined = apply ? { path: OPS.has(kind) ? target.config?.lock : undefined } : undefined
  const inSession = kind === "images" || kind === "trash" || kind === "cache"
  try {
    // 서버로 스크립트를 보내는 종류는 그 스크립트가 잠금을 잡는다
    const session = await openSession(target, inSession && lock ? { lock } : {})
    try {
      const other = await sameMachine(session, target)
      if (other) return refuse(other)
      if (kind === "images") {
        const foreign = await foreignEngine(session)
        if (foreign) return refuse(`docker 명령이 이 서버가 아닌 엔진을 가리킨다(${foreign})`)
        const refs = target.config?.configured_images ? currentRefs(target) : []
        return refs === null ? refuse("설정이 가리키는 이미지를 다시 읽지 못했다") : await images(session, items, apply, await graceNow(session, clearance, target, apply), refs)
      }
      if (kind === "trash" || kind === "cache") {
        const found = kind === "trash" ? { places: WHOLE[TRASH] } : await cachesNow(session, items)
        if ("error" in found) return refuse(found.error)
        const owned = await ownedNow(session, target, found.places)
        if (owned) return refuse(owned)
        return kind === "trash" ? await trash(session, items, apply, clearance, target) : await cache(session, items, apply)
      }
    } finally {
      await session.close()
    }
  } catch (error) {
    if (error instanceof SessionError) {
      write(2, `${error.message}. 아무것도 지우지 않았다\n`)
      return error.code
    }
    if (!(error instanceof Stop)) throw error
    write(2, `멈춤: ${error.message}. 남은 항목은 지우지 않았다\n`)
    return 1
  }
  const dir = mkdtempSync(join(tmpdir(), "mc-delete-"))
  try {
    const files = { config: join(dir, "config.json"), clearance: join(dir, "clearance.json") }
    writeFileSync(files.config, JSON.stringify(target.config ?? {}))
    writeFileSync(files.clearance, JSON.stringify(clearance))
    const { code } = sendScript({ where: target, lock, ...scriptFor(kind, values, items, files) })
    // 바로 앞에서 접속에 성공했으므로 도중에 끊긴 것일 수 있다. 아무것도 지우지 않았다고 말할 수 없다
    if (code !== SSH_FAILED || !apply) return code
    write(2, "멈춤: 일부를 지웠을 수 있다. server_target.ts 부터 다시 조사한다\n")
    return 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
