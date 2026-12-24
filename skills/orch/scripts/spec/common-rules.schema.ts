// store/records/common-rules/<시각>-spec-common.md 의 형식. 쓰는 곳은 spec/common-migrate.ts 의 applyMigration 이다.
// 옮기기 전 공통 지시서(spec-common.md)의 바이트를 그대로 둔 Markdown 이라 필드가 없다.
// `<시각>` 은 보관한 ISO 8601 UTC 시각의 `:` 와 `.` 을 `-` 로 바꾼 값이다. 같은 이름이 있으면 덮지 않고 실패한다.
// 이 경로는 새 공통 지시서의 정리 표시(ownMark)에 적힌다.
export const STORED = {
  path: "store/records/common-rules/<시각>-spec-common.md",
  summary: "`orch spec common-migrate --apply` 가 옮기기 전에 보관한 옛 공통 지시서의 원본이다.",
  cleanup: "자동으로 지우지 않는다. 되돌릴 때 쓴다.",
}
