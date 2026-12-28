import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/remote-branches-notified.json",
  summary: "오래 남은 원격 브랜치에서 마지막으로 알린 끝 커밋을 이름별로 적는다.",
  cleanup: "원격 브랜치가 사라지거나 끝 커밋이 바뀌면 다음 정리에서 항목을 지운다.",
}

export function parseRemoteBranchNotices(value: unknown): Record<string, string> | null {
  return isObject(value) && Object.values(value).every((tip) => typeof tip === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip)) ? (value as Record<string, string>) : null
}
