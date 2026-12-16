export const ALLOWLIST = 'scripts/test-runner/no-process-allowlist.txt'

// 허용 목록 파일의 경로들. `#` 줄과 빈 줄은 건너뛴다
export function parseAllowlist(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}
