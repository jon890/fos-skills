import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { previousCard, type Approval, type ApprovalFile } from "../../../core/approvals.ts"
import type { Preview, Snapshot } from "../../../core/approvals.schema.ts"
import { checked } from "../../../dashboard/board-data/plan.ts"
import { isMarkdown } from "../../board/approval-preview.ts"
import { approvalRoot } from "../../board/board-file.ts"
import { mainCheckout } from "../../git.ts"
import { livePathOr } from "../../folder-paths.ts"
import { pathOf } from "../../paths.ts"

// 파일을 열기 전과 연 뒤의 대상이 같아야 한다. 읽은 바이트 자체를 검사하고 그대로 쓴다.
export function verifiedBytes(root: string, file: string, sha?: string) {
  const stat = checked(root, file)
  if (!stat || stat.nlink !== 1n) throw new Error("보관 파일이 없거나 링크예요")
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.nlink !== 1n || realpathSync(file) !== file) throw new Error("보관 파일이 바뀌었어요")
    const data = readFileSync(fd)
    if (sha !== undefined && createHash("sha256").update(data).digest("hex") !== sha) throw new Error("보관한 시안이 바뀌었어요")
    return data
  } finally {
    closeSync(fd)
  }
}

export function previewRoot(repo: string) {
  const root = pathOf("previews", repo)
  if (!checked(mainCheckout(repo), root, true)) throw new Error("보관 폴더를 확인할 수 없어요")
  return root
}

// 저장소 이름을 바꾼 뒤 옛 루트만 링크로 남긴 경우에는 새 루트부터 다시 검사한다.
export function sameRoot(home: string, saved: string) {
  return typeof saved === "string" && resolve(saved) === saved && realpathSync(saved) === home
}

export function localPreviewPath(root: string, saved: string) {
  const file = livePathOr(saved)
  if (file.startsWith(root + sep)) return file
  const repo = dirname(dirname(root))
  const suffix = root.slice(repo.length) + sep
  const index = file.lastIndexOf(suffix)
  if (index <= 0 || !sameRoot(repo, file.slice(0, index))) throw new Error("다른 저장소의 시안이에요")
  return repo + file.slice(index)
}

export function verifiedPreview(root: string, preview: Preview) {
  const html = verifiedBytes(root, localPreviewPath(root, preview.path), preview.sha256)
  const source = preview.source && verifiedBytes(root, localPreviewPath(root, preview.source.path), preview.source.sha256)
  return { html, source }
}

function snapshot(root: string, entry: Approval): Snapshot {
  const preview = entry.preview!
  const { html, source } = verifiedPreview(root, preview)
  const group = join(root, entry.id)
  if (!checked(root, group, true)) mkdirSync(group)
  const directory = mkdtempSync(join(group, "v" + entry.version + "-"))
  if (!checked(root, directory, true)) throw new Error("보관 폴더를 확인할 수 없어요")
  writeFileSync(join(directory, "preview"), html, { flag: "wx" })
  if (source) writeFileSync(join(directory, "source.md"), source, { flag: "wx" })
  return { directory, version: entry.version, sha256: preview.sha256, markdown: isMarkdown(preview.path), sourceSha: preview.source?.sha256 }
}

// 승인 잠금 안에서 버전을 받은 뒤에만 복사한다. 이전 카드가 없을 때와 자료를 잃은 때를 구분한다.
export function archivePreview(repo: string, entry: Approval, file: ApprovalFile) {
  if (!entry.preview) return
  const home = mainCheckout(approvalRoot(repo))
  const root = previewRoot(repo)
  const prior = previousCard(file, entry)
  let previous: Snapshot | null | "missing" = null
  if (prior) {
    previous = "missing"
    const old = prior.preview?.archive
    try {
      if (old && sameRoot(home, old.home) && old.current?.version === prior.version) previous = { ...old.current, directory: localPreviewPath(root, old.current.directory) }
      else if (prior.preview && !old) previous = snapshot(root, prior)
    } catch {
      /* 덮어쓴 옛 원문이나 연결이 끊긴 사본은 복원할 수 없다. */
    }
  }
  entry.preview.archive = { home, current: snapshot(root, entry), previous }
}
