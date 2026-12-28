import { spawnSync } from "../lib/spawn.ts"
import { WORK_FOLDER_NAMES } from "../../skills/orch/scripts/lib/work-folder.ts"
import { createHash } from "node:crypto"
import { posix } from "node:path"

export const MAIN = "refs/remotes/origin/main"
export const IMPORT_RECORD = "upstream/team-skill-import.json"
export const EXPORT_RECORD = "upstream/team-skill-export.json"

export class ExportError extends Error {}

export function gitResult(repo: string, args: string[], input?: Buffer) {
  // Git 훅의 작업 트리와 인덱스 설정이 다른 저장소의 git 명령에 전해지면 안 된다.
  const env = { ...process.env }
  for (const key of [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_QUARANTINE_PATH",
    "GIT_IMPLICIT_WORK_TREE",
  ])
    delete env[key]
  return spawnSync("git", ["-C", repo, ...args], { env, input, maxBuffer: 256 * 1024 * 1024 })
}

export function git(repo: string, args: string[], input?: Buffer): Buffer {
  const result = gitResult(repo, args, input)
  if (result.status !== 0) throw new ExportError(`Git 명령이 실패했다 (${repo}): git ${args[0]}\n${result.stderr?.toString().trim() || result.error?.message || ""}`.trimEnd())
  return result.stdout
}

export function commit(repo: string, ref: string): string {
  const result = gitResult(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])
  if (result.status !== 0) throw new ExportError(`커밋을 찾지 못했다: ${ref}`)
  return result.stdout.toString().trim()
}

export function ancestor(repo: string, before: string, after: string): boolean {
  const result = gitResult(repo, ["merge-base", "--is-ancestor", before, after])
  if (result.status === 0 || result.status === 1) return result.status === 0
  throw new ExportError(`커밋의 선후 관계를 확인하지 못했다: ${before} ${after}`)
}

export function excluded(rel: string, side: "source" | "team" = "source"): boolean {
  const parts = rel.split("/")
  // 팀의 기존 갱신 기록은 훅을 포함한 스냅샷으로 검증한다.
  return (
    (side === "source" && parts[0] === "hooks") ||
    rel === "references/work-writing-persona.md" ||
    rel === "CHANGELOG.md" ||
    parts[0] === "changes" ||
    parts.some((part) => ["__pycache__", ".git", ".omc", ...WORK_FOLDER_NAMES, ".DS_Store"].includes(part)) ||
    /\.py[co]$/.test(rel)
  )
}

type SkillText = { common: Buffer; version?: string }

/** 발행 버전은 SKILL.md 앞부분에서만 제외한다. 본문의 version 예시는 공용 내용이다. */
export function skillText(raw: Buffer): SkillText {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
  const header = /^(---\r?\n)([\s\S]*?)(^---[ \t]*\r?$)/m.exec(text)
  if (!header || header.index !== 0) return { common: raw }
  const lines = header[2].match(/[^\n]*\n|[^\n]+$/g) ?? []
  let version: string | undefined
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^version[ \t]*:/.test(line)) {
      version = line
      continue
    }
    if (/^metadata:[ \t]*(?:\r?\n)$/.test(line)) {
      const children: string[] = []
      const start = i
      let indent: number | undefined
      let removedVersion = false
      while (/^[ \t]|^\r?\n$/.test(lines[i + 1] ?? "")) {
        const child = lines[++i]
        const width = /^[ \t]+(?=\S)/.exec(child)?.[0].length
        indent ??= width
        if (width !== undefined && width === indent && /^[ \t]+version[ \t]*:/.test(child)) {
          version ??= child.trimStart()
          removedVersion = true
        } else children.push(child)
      }
      if (i > start && removedVersion && children.every((child) => !child.trim())) {
        kept.push(...children)
        continue
      }
      kept.push(line, ...children)
    } else kept.push(line)
  }
  return { common: Buffer.from(header[1] + kept.join("") + header[3] + text.slice(header[0].length)), version }
}

export function preserveVersion(common: Buffer, version?: string): Buffer {
  if (!version) return common
  const text = common.toString("utf8")
  const opening = /^---\r?\n/.exec(text)?.[0]
  if (!opening) throw new ExportError("팀 버전을 보존할 SKILL.md 머리말이 없다")
  return Buffer.from(opening + version.replace(/\r?\n$/, opening.endsWith("\r\n") ? "\r\n" : "\n") + text.slice(opening.length))
}

export type FileContent = { common: Buffer; executable: boolean; raw: Buffer; version?: string }
export type Snapshot = Map<string, FileContent>

export function fileContent(key: string, raw: Buffer, executable: boolean): FileContent {
  const content = key.split("/").length === 2 && key.endsWith("/SKILL.md") ? skillText(raw) : { common: raw }
  return { ...content, raw, executable }
}

export function equal(a: FileContent | undefined, b: FileContent | undefined): boolean {
  return a === b || Boolean(a && b && a.executable === b.executable && a.common.equals(b.common))
}

export function changes(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => !equal(before.get(key), after.get(key)))
}

// 양쪽 배치에서 같은 논리 경로를 쓴다. 길이를 포함해 바이너리 내용과 파일 경계를 구분한다.
export function hashSnapshot(files: Snapshot): string {
  const hash = createHash("sha256")
  const paths = [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  for (const key of paths) {
    const { common, executable } = files.get(key)!
    const name = Buffer.from(`skills/${key}`)
    hash.update(`${name.length}:`).update(name)
    hash
      .update(executable ? "1" : "0")
      .update(`${common.length}:`)
      .update(common)
  }
  return hash.digest("hex")
}

export type TeamSnapshot = { files: Snapshot; roots: Map<string, string> }
export type Entry = { mode: string; oid: string }

export function entries(repo: string, ref: string, paths: string[]): Map<string, Entry> {
  const tree = git(repo, ["ls-tree", "-r", "-z", ref, "--", ...paths])
  const result = new Map<string, Entry>()
  for (const line of new TextDecoder("utf-8", { fatal: true }).decode(tree).split("\0")) {
    if (!line) continue
    const tab = line.indexOf("\t")
    const [mode, , oid] = line.slice(0, tab).split(" ")
    result.set(line.slice(tab + 1), { mode, oid })
  }
  return result
}

export function readBlobs(repo: string, requested: Iterable<Entry>, cache = new Map<string, Buffer>()): Map<string, Buffer> {
  const missing = [...new Set([...requested].map(({ oid }) => oid))].filter((oid) => !cache.has(oid))
  if (!missing.length) return cache
  const batch = git(repo, ["cat-file", "--batch"], Buffer.from(missing.join("\n") + "\n"))
  let offset = 0
  for (const oid of missing) {
    const end = batch.indexOf(10, offset)
    const [found, type, size] = batch.toString("ascii", offset, end).split(" ")
    if (end < 0 || oid !== found || type !== "blob" || !/^\d+$/.test(size ?? "")) {
      throw new ExportError(`Git 파일을 읽지 못했다: ${oid}`)
    }
    const next = end + 1 + Number(size)
    if (batch[next] !== 10) throw new ExportError(`Git 파일을 읽지 못했다: ${oid}`)
    cache.set(oid, batch.subarray(end + 1, next))
    offset = next + 1
  }
  return cache
}

export function teamReader(repo: string, skills: string[], plugin: string) {
  const cache = new Map<string, Buffer>()
  const snapshots = new Map<string, TeamSnapshot>()
  const logical = skills.map((name) => `skills/${name}`)
  const physical = skills.map((name) => `plugins/${plugin}/skills/${name}`)
  const read = (ref: string): TeamSnapshot => {
    const cached = snapshots.get(ref)
    if (cached) return cached
    const tree = entries(repo, ref, [...logical, ...physical, "skills", "plugins"])
    const selected = new Map<string, Entry>()
    const roots = new Map<string, string>()
    const links = new Map<string, Entry>()
    for (const [index, root] of logical.entries()) {
      const link = tree.get(root)
      const linked = physical[index]
      if (link && link.mode !== "120000") throw new ExportError(`팀 스킬 경로가 디렉터리가 아니다: ${root}`)
      if (link) links.set(root, link)
      const target = link ? linked : root
      if (
        target
          .split("/")
          .slice(0, -1)
          .some((_, idx, parts) => tree.has(parts.slice(0, idx + 1).join("/")))
      ) {
        throw new ExportError(`팀 스킬의 상위 경로가 디렉터리가 아니다: ${target}`)
      }
      if (tree.has(target) && target !== root) throw new ExportError(`팀 스킬 본체가 디렉터리가 아니다: ${target}`)
      roots.set(skills[index], target)
      for (const [path, entry] of tree) {
        if (!path.startsWith(`${target}/`)) continue
        const rel = path.slice(target.length + 1)
        if (excluded(rel, "team")) continue
        if (!["100644", "100755"].includes(entry.mode)) throw new ExportError(`팀 스킬에 일반 파일이 아닌 경로가 있다: ${path}`)
        selected.set(`${skills[index]}/${rel}`, entry)
      }
      if (link && ![...selected.keys()].some((key) => key.startsWith(`${skills[index]}/`))) {
        throw new ExportError(`팀 스킬 링크에 본체가 없다: ${root}`)
      }
    }

    readBlobs(repo, [...selected.values(), ...links.values()], cache)
    for (const [root, { oid }] of links) {
      const target = cache.get(oid)!.toString()
      if (target !== `../${roots.get(posix.basename(root))}`) {
        throw new ExportError(`팀 스킬 링크가 정해진 본체를 가리키지 않는다: ${root}`)
      }
    }
    const files = new Map([...selected].map(([key, { oid, mode }]) => [key, fileContent(key, cache.get(oid)!, mode === "100755")]))
    const snapshot = { files, roots }
    snapshots.set(ref, snapshot)
    return snapshot
  }
  return read
}
