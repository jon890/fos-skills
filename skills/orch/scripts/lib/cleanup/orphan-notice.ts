// 주인 없이 남은 것을 주 Run 에 ORPHAN-KEPT 하나로 모아 알린다. 유예가 지난 알림 대상만, 한 번만 알린다.
// 보내기에 성공했을 때만 알린 시각을 적어, 실패하면 다음 틱이 다시 보낸다. Run 이 없으면 보내지도 적지도 않는다.

import { existsSync } from "node:fs"
import { orchWord } from "../commands.ts"
import { sendNotice } from "../coordinator/run-notice.ts"
import { shQuote } from "../py.ts"
import { GRACE_MS, loadEntries, saveEntries, withOrphanLock, type Entry } from "./orphan-record.ts"

// 알림 하나에 이름을 적는 무시 파일 수
const NAMES_SHOWN = 10

export function orphanItem(repo: string, key: string, entry: Entry): string {
  const branch = entry.branch ?? key.replace(/^branch:/, "")
  const where = entry.path ? `${entry.path} (브랜치 ${branch})` : `브랜치 ${branch} (워크트리 없음)`
  const kept = entry.kept ?? []
  const facts = [
    `앞선 커밋 ${entry.ahead ?? "?"}개`,
    ...(entry.path ? [`커밋 안 된 파일 ${entry.dirty ?? "?"}개`] : []),
    `마지막 커밋 ${entry.lastCommitAt ?? "알 수 없음"}`,
    ...(kept.length ? [`남길 무시 파일 ${kept.slice(0, NAMES_SHOWN).join(", ")}${kept.length > NAMES_SHOWN ? ` 밖 ${kept.length - NAMES_SHOWN}개` : ""}`] : []),
  ]
  const lost = entry.lost?.[0]
  // 폴더가 지워진 워크트리는 prune 해야 이어 가거나 버릴 수 있다
  const gone = entry.path && !existsSync(entry.path) ? `git -C ${shQuote(repo)} worktree prune && ` : ""
  const resume = lost
    ? `${orchWord()} worker resume --dispatch ${lost}`
    : entry.path && !gone
      ? `${orchWord()} worker launch --worktree ${shQuote(entry.path)} <지시서>`
      : `${gone}git -C ${shQuote(repo)} worktree add <폴더> ${shQuote(branch)}`
  return [
    `- ${where}: ${facts.join(", ")}`,
    `  이유: ${entry.reasons.join(", ")}`,
    `  이어 가기: ${resume}`,
    `  버리기: ${gone}${orchWord()} cleanup discard ${shQuote(gone ? branch : (entry.path ?? branch))} --repo ${shQuote(repo)}`,
  ].join("\n")
}

// 알린 대상 수를 돌려준다. 잠금을 잡지 못하면 0 이다
export async function sendOrphanNotice(repo: string, run: string | null, now = Date.now(), send: typeof sendNotice = sendNotice): Promise<number> {
  if (!run) return 0
  const done = await withOrphanLock(repo, async () => {
    const entries = loadEntries(repo)
    const due = Object.entries(entries).filter(([, entry]) => entry.verdict === "notify" && !entry.notified_at && entry.first_seen && now - Date.parse(entry.first_seen) >= GRACE_MS)
    if (!due.length) return 0
    const text = [`주인 없이 남은 워크트리와 브랜치 ${due.length}개가 24시간 넘게 남아 있다.`, ...due.map(([key, entry]) => orphanItem(repo, key, entry))].join("\n")
    send("ORPHAN-KEPT", null, text, run, repo)
    for (const [, entry] of due) entry.notified_at = new Date(now).toISOString()
    saveEntries(repo, entries)
    return due.length
  })
  return done?.value ?? 0
}
