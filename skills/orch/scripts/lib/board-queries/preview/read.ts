import { realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { blocked, comparePreview, embeddedBody, type Comparison } from "../../../../../../modules/work-board/preview/compare.ts"
import { latest, previousCard, type Approval } from "../../../core/approvals.ts"
import { parseFile, type Snapshot } from "../../../core/approvals.schema.ts"
import { approvalsFile } from "../../board/approvals.ts"
import { isMarkdown } from "../../board/approval-preview.ts"
import { approvalRoot } from "../../board/board-file.ts"
import { livePathOr } from "../../folder-paths.ts"
import { mainCheckout } from "../../git.ts"
import { previewRoot, verifiedBytes } from "./archive.ts"

const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data)

function stored(root: string, id: string, copy: Snapshot) {
  const dir = livePathOr(copy.directory)
  if (!Number.isSafeInteger(copy.version) || dirname(dir) !== join(root, id) || !basename(dir).startsWith("v" + copy.version + "-")) return null
  if (typeof copy.sha256 !== "string" || typeof copy.markdown !== "boolean" || (copy.sourceSha !== undefined && typeof copy.sourceSha !== "string")) return null
  const data = verifiedBytes(root, join(dir, "preview"), copy.sha256)
  if (copy.sourceSha !== undefined) return decode(verifiedBytes(root, join(dir, "source.md"), copy.sourceSha))
  return copy.markdown ? decode(data) : embeddedBody(decode(data))
}

function original(root: string, home: string, entry: Approval) {
  const preview = entry.preview
  if (!preview) return null
  if (preview.archive !== undefined) {
    const { current, home: owner } = preview.archive
    if (home !== owner || current.version !== entry.version || current.sha256 !== preview.sha256 || current.sourceSha !== preview.source?.sha256 || current.markdown !== isMarkdown(preview.path))
      return null
    return stored(root, entry.id, current)
  }
  // 구형 카드는 카드 자체가 지정한 파일만 사용한다.
  const data = verifiedBytes(root, livePathOr(preview.path), preview.sha256)
  if (preview.source) return decode(verifiedBytes(root, livePathOr(preview.source.path), preview.source.sha256))
  return isMarkdown(preview.path) ? decode(data) : embeddedBody(decode(data))
}

// runtimeRepos.query가 확인한 저장소에서만 호출한다. 경로나 HTML을 응답에 넣지 않는다.
export function readPreview(repo: string, id: string, version: number): Comparison {
  try {
    const home = mainCheckout(approvalRoot(repo))
    if (realpathSync(home) !== home || realpathSync(repo) !== repo) return blocked("승인 저장소를 확인할 수 없어요")
    const file = approvalsFile(repo).read((path) => parseFile(decode(verifiedBytes(home, path))))
    const entry = latest(file, id)
    if (!entry || entry.version !== version || entry.state !== "open") return blocked("현재 열린 카드가 아니에요")
    const root = previewRoot(repo)
    const text = original(root, home, entry)
    if (text === null) return blocked("시안 원문을 확인할 수 없어요")
    return comparePreview(text, () => {
      const prior = previousCard(file, entry)
      const archive = entry.preview?.archive
      if (!archive) return prior ? original(root, home, prior) : undefined
      const prev = archive.previous
      if (prev === null && !prior) return undefined
      if (
        !prev ||
        prev === "missing" ||
        !(prev.version > 0 && prev.version < version) ||
        (prior && (prior.version !== prev.version || prior.preview?.sha256 !== prev.sha256 || prior.preview?.source?.sha256 !== prev.sourceSha))
      )
        return null
      return stored(root, id, prev)
    })
  } catch {
    return blocked("승인 기록이나 보관한 시안이 없거나 바뀌었어요")
  }
}
