export const REPLY_MAP_FORMAT = `회신 map 은 JSON 객체 {"THREAD_ID": "본문"} 이거나 줄마다 THREAD_ID<탭>본문파일 인 TSV 다.
TSV 의 상대 경로는 map 파일이 있는 폴더 기준이다. map 대신 - 를 주면 표준 입력에서 읽는다.`

export function replyMapExamples(command: string): string {
  return `예시: ${command} --repo owner/repo --pr 1 map.json
예시: ${command} --repo owner/repo --pr 1 map.tsv`
}
