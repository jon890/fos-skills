// 공개 지식 문서를 원격 기본 브랜치의 고정 커밋에서 읽는다(설계 「검색과 송신 쪽 변경」, REQ4, REQ10).
// 받는 쪽 문서 대조(knowledge-public-review.ts), 아침 묶음의 겹침 표시(knowledge.ts), 관련 작업의 검색(knowledge-candidates.ts search)이 이 함수를 함께 쓴다.
//
// 차례:
//   1. `git ls-remote --symref <원격> HEAD` 로 기본 브랜치와 그 커밋을 정한다. 이 커밋을 끝까지 쓴다(중간에 원격이 움직여도 섞이지 않는다)
//   2. 받을 git 폴더(gitDir)로 그 브랜치를 받고 고정 커밋이 들어왔는지 본다
//   3. 고정 커밋 트리의 docs/knowledge/public/ 바로 아래 일반 파일(100644, 100755) 가운데 .md 만 읽는다.
//      심볼릭 링크, 하위 폴더, 작업 트리, 다른 브랜치와 PR 은 원본으로 쓰지 않는다
// 조회 실패와 무결과를 나눈다. 실패는 ok: false, 문서가 없으면 ok: true 에 빈 목록이다.
// 확인 날짜가 없거나 날짜 꼴이 아니면 verified 는 null(날짜 모름)이다.
// git 은 lib/proc.ts 의 run 으로 부른다. 테스트는 withRun 으로 가짜 실행 함수를 넣는다.

import { existsSync } from "node:fs"
import { join } from "node:path"
import { keyOfPath, parseDoc, PUBLIC_DIR, type PublicDoc } from "../../core/knowledge-public.ts"
import { orchDir } from "../paths.ts"
import { run } from "../proc.ts"
import { makeFolder } from "../folder-place.ts"

export type PublicFile = { path: string; key: string; text: string; doc: PublicDoc | null; verified: string | null }
export type PublicRead = { ok: true; commit: string; branch: string; files: PublicFile[] } | { ok: false; error: string }

// 받는 쪽과 검색이 원격 객체를 받아 둘 bare 저장소. 저장소 checkout 의 작업 트리와 참조를 건드리지 않는다
export function publicDataDir(repo: string): string {
  return join(orchDir(repo), "data", "knowledge-public-repo")
}

export function publicCacheDir(repo: string): string {
  return join(publicDataDir(repo), "cache.git")
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200)

function gitIn(gitDir: string, args: string[], timeoutMs = 60_000) {
  return run(["git", "--git-dir", gitDir, ...args], { timeoutMs })
}

// 원격의 기본 브랜치와 그 커밋. 실패하면 이유다
export function remoteHead(remote: string, cwd?: string): { branch: string; commit: string } | { error: string } {
  const done = run(["git", "ls-remote", "--symref", remote, "HEAD"], { timeoutMs: 60_000, ...(cwd ? { cwd } : {}) })
  if (done.timedOut) return { error: "원격 조회가 시간 한도를 넘겼다" }
  if (done.code !== 0) return { error: `원격 조회 실패: ${oneLine(done.stderr) || `종료 코드 ${done.code}`}` }
  const ref = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(done.stdout)
  const sha = /^([0-9a-f]{40})\s+HEAD$/m.exec(done.stdout)
  if (!ref || !sha) return { error: "원격 기본 브랜치를 읽지 못했다" }
  return { branch: ref[1], commit: sha[1] }
}

// 고정 커밋을 gitDir 에 받는다. 이미 있으면 받지 않는다
export function fetchCommit(gitDir: string, remote: string, branch: string, commit: string): string | null {
  // 만들다 끊기면 빈 폴더만 남는다. 폴더가 아니라 HEAD 로 만들었는지 본다
  if (!existsSync(join(gitDir, "HEAD"))) {
    makeFolder(gitDir)
    const init = run(["git", "init", "--bare", "-q", gitDir], { timeoutMs: 30_000 })
    if (init.code !== 0) return `받을 저장소를 만들지 못했다: ${oneLine(init.stderr)}`
  }
  if (gitIn(gitDir, ["cat-file", "-e", `${commit}^{commit}`]).code === 0) return null
  const got = gitIn(gitDir, ["fetch", "-q", "--no-tags", remote, `refs/heads/${branch}`], 120_000)
  if (got.code !== 0) return `기본 브랜치를 받지 못했다: ${oneLine(got.stderr) || `종료 코드 ${got.code}`}`
  if (gitIn(gitDir, ["cat-file", "-e", `${commit}^{commit}`]).code !== 0) return "고정한 커밋을 받지 못했다"
  return null
}

// 원고의 해시에 들어가는 순서. localeCompare 는 언어 설정마다 영문과 한글의 앞뒤가 달라, 내용이 같은 원고의 해시가 바뀌고 받은 승인이 사라진다
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

// 고정 커밋 트리의 공개 문서. 일반 파일만 읽는다
export function filesAt(gitDir: string, commit: string): PublicFile[] | { error: string } {
  const listed = gitIn(gitDir, ["ls-tree", "-z", commit, "--", `${PUBLIC_DIR}/`])
  if (listed.code !== 0) return { error: `공개 폴더를 읽지 못했다: ${oneLine(listed.stderr)}` }
  const files: PublicFile[] = []
  for (const entry of listed.stdout.split("\0")) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(entry)
    if (!m) continue
    const [, mode, type, object, path] = m
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue
    const key = keyOfPath(path)
    if (key === null) continue
    const blob = gitIn(gitDir, ["cat-file", "blob", object])
    if (blob.code !== 0) return { error: `${path} 를 읽지 못했다: ${oneLine(blob.stderr)}` }
    const doc = parseDoc(blob.stdout)
    files.push({ path, key, text: blob.stdout, doc, verified: doc?.verified ?? null })
  }
  return files.sort((a, b) => byCodeUnit(a.path, b.path))
}

// 원격 기본 브랜치를 고정하고 공개 문서를 읽는다. remote 는 원격 이름(cwd 의 저장소 기준)이나 주소, 경로다
export function readPublicDocs(input: { remote: string; gitDir: string; cwd?: string }): PublicRead {
  const head = remoteHead(input.remote, input.cwd)
  if ("error" in head) return { ok: false, error: head.error }
  const fetched = fetchCommit(input.gitDir, input.remote, head.branch, head.commit)
  if (fetched !== null) return { ok: false, error: fetched }
  const files = filesAt(input.gitDir, head.commit)
  if ("error" in files) return { ok: false, error: files.error }
  return { ok: true, commit: head.commit, branch: head.branch, files }
}
