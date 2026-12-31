import { onSend } from "../pr/guarded-port.ts"
import { WriteHeld } from "../queue/protection.ts"
import { localPreflight } from "../pr/guarded-write.ts"
// 완료한 작업은 PR 조회가 먼저다. 의도를 기록한 뒤에는 생성 응답을 잃어도 조회만 한다.
import { isObject } from "../../core/json.ts"
import { repoIdentity } from "../distribution/multi-mac-policy.ts"
import { git } from "../git.ts"
import { matchedEntry, readPrivateWords } from "../private-words.ts"
import { ghRepoFacts, reservedError, withGhReserveErrors } from "../github/gh.ts"
import { github } from "../github/port.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { specMeta } from "../spec/spec-frontmatter.ts"
import { cloudSettings } from "../machine/machine-config.ts"
import { STALL_MS } from "./confirm.ts"
import { cloudMark } from "./prompt.ts"
import { cloudIssue } from "./board.ts"
import { quoted } from "./codex-text.ts"
import { prBaseOf } from "./gate.ts"
import { cloudFile, cloudRecords, foundPr, endCloud, movedHead, PR_GONE, updateCloudRecord, type CloudRecord } from "./records.ts"

type Remote = string | null | undefined

export function remoteHead(repo: string, row: CloudRecord): Remote {
  if (repoIdentity(repo) !== row.codex?.slug) return undefined
  const ref = "refs/heads/" + row.branch
  const result = git(repo, ["ls-remote", "--exit-code", "--heads", "origin", ref])
  if (result.code === 2) return null
  const [head, name] = result.stdout.trim().split("\t")
  return result.code === 0 && name === ref && /^[a-f0-9]{40}$/.test(head) ? head : undefined
}

// 답의 커밋이 원격 작업 브랜치의 마지막 커밋인지. 브랜치가 없으면 불일치다
export const headRemoteOf = (head: string, remote: Remote) => (remote === undefined ? "미확인" : remote === head ? "일치" : "불일치")

function changed(repo: string, row: CloudRecord, head: string) {
  const start = row.codex!.start
  if (start === head) return false
  const ok = (...args: string[]) => git(repo, args).code === 0
  return ok("fetch", "--no-tags", "origin", "refs/heads/" + row.branch) && ok("merge-base", "--is-ancestor", start, head) && git(repo, ["diff", "--quiet", start, head, "--"]).code === 1
}

function find(repo: string, row: CloudRecord) {
  const got = github().pulls.list({ state: "all", head: row.branch, limit: 100, fields: "number,url,headRefName,headRefOid,baseRefName,body,state,isCrossRepository" }, { cwd: repo, cache: false })
  if (!got.ok || !Array.isArray(got.value)) return null
  if (!got.value.length) return "absent"
  const [pr] = got.value
  if (
    got.value.length !== 1 ||
    !isObject(pr) ||
    typeof pr.number !== "number" ||
    !Number.isSafeInteger(pr.number) ||
    pr.isCrossRepository !== false ||
    pr.url !== "https://github.com/" + row.codex!.slug + "/pull/" + pr.number ||
    pr.headRefName !== row.branch ||
    pr.headRefOid !== row.codex!.head ||
    pr.baseRefName !== row.base ||
    typeof pr.body !== "string" ||
    pr.body
      .split(/\r?\n/)
      .filter((line) => line.includes("<!-- orch-cloud "))
      .join("\n") !== cloudMark(row.id) ||
    !["OPEN", "CLOSED", "MERGED"].includes(String(pr.state))
  )
    return "different"
  return { number: pr.number, state: pr.state }
}

function permitted(repo: string, row: CloudRecord) {
  const meta = specMeta(row.spec)
  return meta?.branch === row.branch && meta.permissions.includes("pr-create") && meta.merge?.draft === undefined && (prBaseOf(meta) ?? ghRepoFacts(repo, row.codex!.slug).defaultBranch) === row.base
}

// 보드에 이슈가 연결된 작업은 본문에 그 주소가 없으면 머지 검사가 막는다. 읽지 못하면 줄 없이 열어 그 검사가 알리게 한다
function issueLine(repo: string, row: CloudRecord): string[] {
  try {
    const issue = cloudIssue(repo, row.item, { key: row.row.cloud?.key ?? null, issue: row.row.cloud?.issue ?? null })
    return issue ? ["", `이슈: ${issue}`] : []
  } catch {
    return []
  }
}

// 사용자의 비공개 낱말이 든 칸은 넣지 않는다. 줄바꿈으로 나뉜 낱말도 본다. 낱말은 어디에도 출력하지 않는다
function withoutPrivate() {
  const words = readPrivateWords()
  return (text: string | undefined) => (text !== undefined && [text, text.replace(/\s*\n\s*/g, "")].every((one) => matchedEntry(one, words) === null) ? text : undefined)
}

function create(repo: string, row: CloudRecord) {
  const c = row.codex!
  const shared = withoutPrivate()
  const summary = shared(c.text?.summary)
  const checks = shared(c.text?.checks)
  const specTitle = shared(row.title)
  const title = shared(c.text?.title) ?? specTitle ?? "Codex 클라우드 작업"
  const body = [
    cloudMark(row.id),
    "",
    "## 배경",
    specTitle ?? "지시서 제목은 넣지 않았습니다.",
    ...issueLine(repo, row).filter((line) => shared(line) !== undefined),
    "",
    "## 변경",
    `Codex 클라우드에서 작업한 \`${row.branch}\` 브랜치를 \`${row.base}\`에 반영합니다.`,
    "",
    summary ? quoted(summary) : "클라우드의 답에 변경 설명이 없습니다.",
    "",
    "## 확인",
    checks ? quoted(checks) : "클라우드의 답에 확인한 방법이 없습니다.",
    "",
    `맥에서 시작 커밋 ${c.start}과 원격 작업 커밋 ${c.head}의 관계와 변경을 확인했습니다.`,
  ].join("\n")
  github().pulls.create({ host: "github.com", slug: c.slug }, { head: row.branch, base: row.base!, title, body }, { cwd: repo })
}

const io = { remoteHead, changed, find, permitted, create }

export function reconcileCodex(repo: string, id: string, now = Date.now(), deps = io) {
  try {
    withGhReserveErrors(() => reconcile(repo, id, now, deps))
  } catch (error) {
    // 다른 서비스의 몫을 남기려고 조회를 쉬었다. PR 이나 허락이 없는 것이 아니므로 사람에게 넘기지 않고 다음 틱에 다시 본다
    if (!reservedError(error)) throw error
  }
}

function reconcile(repo: string, id: string, now: number, deps: typeof io) {
  const lock = cloudFile(repo).beside(".codex-" + encodeURIComponent(id) + ".lock")
  return withOwnerLock(lock, () => {
    const row = cloudRecords(repo).find((r) => r.id === id)
    if (!row?.codex || row.state !== "running" || row.codex.handoff) return
    const c = row.codex
    const deadline = (row.launchedAt ?? row.startedAt) + cloudSettings().deadlineMin * 60000
    const save = (edit: (entry: CloudRecord) => void) =>
      updateCloudRecord(repo, id, (r) => {
        if (r.state === "running" && r.codex && !r.codex.handoff) edit(r)
      })
    const pass = (reason: string, remote = deps.remoteHead(repo, row)) =>
      save((r) => {
        if (r.codex!.finishedAt !== c.finishedAt) return
        r.codex!.handoff = reason
        r.codex!.remote = remote === undefined ? "미확인" : remote === null ? "없음" : "있음"
        if (r.codex!.head && r.codex!.result !== "done") r.codex!.headRemote = headRemoteOf(r.codex!.head, remote)
      })
    if (c.result !== "done") {
      const remote = deps.remoteHead(repo, row)
      if (c.finishedAt !== undefined) return pass(c.result === "decision" ? "결정 필요" : c.result === "stopped" ? "작업 중단" : "종료 답 확인 실패", remote)
      if (now >= deadline) return pass("종료 확인 기한 초과", remote)
      if (remote && row.branchHead?.sha !== remote) save((r) => movedHead(r, remote, now))
      else if (remote && row.branchHead && now - row.branchHead.at >= STALL_MS) pass("첫 push 뒤 새 커밋 없음", remote)
      return
    }
    const recover = () => {
      let pr: ReturnType<typeof find>
      try {
        pr = deps.find(repo, row)
      } catch (error) {
        if (reservedError(error)) throw error
        pr = null
      }
      if (pr === "absent") return false
      if (pr === null) {
        if (now >= deadline) pass("PR 조회 실패")
      } else if (pr === "different") pass("PR의 저장소, 작업 표시, 브랜치 또는 커밋 불일치")
      else
        save((r) => {
          foundPr(r, { number: pr.number, branch: r.branch }, now, "mark")
          if (pr.state !== "OPEN") {
            r.codex!.merged = pr.state === "MERGED"
            endCloud(r, PR_GONE, now)
          }
        })
      return true
    }
    if (repoIdentity(repo) !== c.slug) return pass("원격 저장소 불일치")
    if (recover()) return
    if (c.finishedAt !== undefined && c.finishedAt >= deadline && c.intentAt === undefined) return pass("종료 확인 기한 초과")
    if (c.intentAt !== undefined) {
      if (now >= deadline) pass("PR 생성 결과 미확인")
      return
    }
    if (!deps.permitted(repo, row)) return pass("PR 생성 허락 또는 지시서 확인 실패")
    const head = deps.remoteHead(repo, row)
    if (!head || head !== c.head || !deps.changed(repo, row, head)) return pass("원격 커밋이나 변경 확인 실패", head)
    let claimed = false
    save((r) => {
      if (r.codex!.intentAt === undefined) {
        r.codex!.intentAt = now
        claimed = true
      }
    })
    if (!claimed) return
    let still: boolean
    try {
      still = deps.remoteHead(repo, row) === head && deps.permitted(repo, row)
    } catch (error) {
      // 아직 PR 을 만들지 않았다. 의도를 남기면 다음 틱이 만들지 않고 조회만 한다
      if (reservedError(error))
        save((r) => {
          if (r.codex!.intentAt === now) delete r.codex!.intentAt
        })
      throw error
    }
    if (!still) return pass("PR 생성 직전 브랜치 또는 허락 변경")
    const current = cloudRecords(repo).find((r) => r.id === id)
    if (current?.state !== "running" || current.codex?.handoff) return
    let sent = false
    try {
      localPreflight({ kind: "create", cwd: repo, repo: { host: "github.com", slug: c.slug }, branch: row.branch })
      onSend(
        () => {
          sent = true
        },
        () => deps.create(repo, row),
      )
    } catch (error) {
      if (!sent && error instanceof WriteHeld) {
        save((r) => {
          const current = r.codex!
          if (current.intentAt !== now || current.finishedAt !== c.finishedAt) return
          delete current.intentAt
          if (now >= deadline) {
            current.handoff = "PR 생성 기한까지 발송 보류 · " + error.message.trim()
            current.remote = "있음"
          }
        })
        return
      }
      // 이미 발송했으면 의도를 남겨 다음 틱도 조회만 한다.
    }
    recover()
  })
}
