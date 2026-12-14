#!/usr/bin/env node
// 주소 변경 알림 테스트가 자식 프로세스로 부르는 진입점. 테스트마다 다른 맥의 환경 변수(가짜 orca, 머신 정책, 머신 폴더)로 lib/distribution/address-notice.ts 를 부른다.
//   address-notice-driver.ts <저장소> <코디네이터 터미널> [closed]   notifyAddress 가 낸 줄을 그대로 낸다. closed 를 주면 모든 이슈를 닫힌 것으로 본다
import { notifyAddress } from '../../scripts/lib/distribution/address-notice.ts'
import { withIssuesGitHub } from '../fixtures/issues-github.ts'

const [repo, terminal, closed] = process.argv.slice(2)
const print = () => {
  for (const line of notifyAddress(repo, terminal, () => closed === 'closed')) process.stdout.write(line + '\n')
}
// GitHub 는 GITHUB_ISSUES_STATE 상태 파일의 메모리 모델이다(tests/fixtures/issues-github.ts)
const state = process.env.GITHUB_ISSUES_STATE
if (state) withIssuesGitHub(state, print)
else print()
