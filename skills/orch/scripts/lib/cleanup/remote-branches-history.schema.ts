export const STORED = {
  path: "store/records/remote-branches-history.jsonl",
  summary: "삭제한 원격 브랜치의 이름과 끝 커밋, 복원 명령을 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다.",
}

export type RemoteBranchDeletion = { at: string; name: string; tip: string; pr: number | null; restore: string }
