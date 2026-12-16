// plan 테스트의 명령 경계, 임시 파일, 스펙과 설계 입력을 제공한다. 실행 도우미 없이 가져다 쓸 수 있다.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const SKILL_DIR = join(import.meta.dirname, '..')
export const SCRIPTS_DIR = join(SKILL_DIR, 'scripts')

// 명령 경계. 실행 argv 의 앞부분이다
export const VERIFY = [process.execPath, join(SCRIPTS_DIR, 'verify_task.ts')]
export const FEATURE = [process.execPath, join(SCRIPTS_DIR, 'check_feature.ts')]
export const DOC_CHECKS = [process.execPath, join(SCRIPTS_DIR, 'run_doc_checks.ts')]
export const OVERLAY = [process.execPath, join(SCRIPTS_DIR, 'overlay_paths.ts')]
export const PLAN_NUMBER = [process.execPath, join(SCRIPTS_DIR, 'plan_number.ts')]
export const PLAN_FOLDERS = [process.execPath, join(SCRIPTS_DIR, 'plan_folders.ts')]
export const PLAN_COPY = [process.execPath, join(SCRIPTS_DIR, 'plan_copy.ts')]

const roots: string[] = []
process.on('exit', () => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

export function tempDir(prefix = 'plan-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

export function write(path: string, text = '', mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
  return path
}

export function read(path: string): string {
  return readFileSync(path, 'utf8')
}

// 기능 스펙과 기술 설계의 올바른 예. check_feature 와 verify_task 의 계획 검사가 함께 쓴다
export const VALID = `# 취소
확인: 2026-11-02
## 목표
작업 취소
## 범위
소유자의 작업
## 요구사항과 인수 조건
| ID | 요구사항 | 인수 조건 |
| --- | --- | --- |
| R1 | 권한 | 타 사용자는 거부 |
| R2 | 멱등성 | 반복해도 부작용 없음 |
## 설계
실행 API 의 상태를 통합 테스트로 확인한다.
## 결정
| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| D1 | 취소 권한 | 소유자만 | 사용자 2026-11-02 | 대리 취소 요청이 없었다 |
| D2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |
`
export const UNCONFIRMED = VALID.replace('확인: 2026-11-02\n', '')
export const VALID_REQ = VALID.replaceAll('| R', '| REQ').replaceAll('| D', '| DECISION')
export const DESIGN = `# 기술 설계
## 요구사항 연결
| ID | 해결 방법 |
| --- | --- |
| REQ1 | 작업 모듈이 권한을 검사한다 |
| REQ2 | 조건부 상태 갱신을 사용한다 |
## 책임과 경계
작업 모듈이 상태를 소유한다.
## 인터페이스와 데이터
기존 API 와 저장소를 사용한다.
## 실패와 일관성
권한을 상태 변경 전에 검사한다.
## 검증 전략
API 와 저장 상태를 통합 검증한다.
## 결정
없음: 기존 구조를 유지한다.
`
