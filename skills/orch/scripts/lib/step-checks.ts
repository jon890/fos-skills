// 배포 뒤 확인(docs/features/board-follow/design.md 「배포 뒤 확인」)의 설정 읽기와 루프 실행.
import { WORKER_KEYS, loadConfig, section } from './config.ts'

// 설정 worker.readonly_tools. 확인 명령의 첫 낱말로 받는 등록 도구다(설계 DECISION32)
export function readonlyTools(repo: string): string[] {
  const value = section<{ readonly_tools?: unknown }>(loadConfig(repo), 'worker', WORKER_KEYS).readonly_tools
  return Array.isArray(value) ? value.filter((tool): tool is string => typeof tool === 'string') : []
}
