# 큐가 포크 전체를 확인하는 절차

[설계](design.md)의 REQ11~14에 적용한다. **GHES 3.20의 일반 큐 인증으로는 비공개 원본의 정상 머지를 지원할 근거를 찾지 못했다.** [버전별 보장](fork-coverage.md)과 현재 인증으로 실제 읽을 수 있는 범위를 나눠 본다. 아래는 설계이며 실제 저장소나 권한을 변경해 검증한 결과가 아니다.

## GHES 3.20에서 확인할 수 있는 사실

같은 호스트와 같은 인증으로 다음 응답을 읽는다. 인증이 바뀌거나 같음을 확인하지 못하면 앞선 결과를 재사용하지 않는다. 인증값은 기록하지 않는다.

| 조회 | 대조할 값과 한계 |
| --- | --- |
| [GET /meta](https://docs.github.com/en/enterprise-server@3.20/rest/meta/meta#get-github-meta-information) | `installed_version`으로 버전을 고른다. 누락되면 버전 근거가 없다. |
| [저장소](https://docs.github.com/en/enterprise-server@3.20/graphql/reference/repos#repository) | 원격이 포크면 REST의 source를 다시 조회한다. node_id와 GraphQL id, 이름, visibility와 원본의 isFork=false를 대조한다. forkCount는 전체 네트워크 수지만 권한 밖 포함 여부가 명시되지 않았다. |
| 조회 주체와 [조직 멤버십](https://docs.github.com/en/enterprise-server@3.20/rest/orgs/members#get-organization-membership-for-a-user) | 개인 원본은 viewer.id와 owner.id를 대조한다. 조직은 해당 viewer와 조직의 node_id가 응답과 같고 state=active, role=admin인지 본다. 조직 소유자 자격만으로 개인에게 모든 포크 읽기가 적용된다고 추론하지 않는다. |
| [OAuth 범위](https://docs.github.com/en/enterprise-server@3.20/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)와 [조직 정책](https://docs.github.com/en/enterprise-server@3.20/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization) | X-OAuth-Scopes의 repo도 조직별 접근 허용을 증명하지 않는다. classic 토큰도 다른 조직이 차단할 수 있다. 이미 보이는 조직만 확인하면 숨은 포크 소유 조직을 놓칠 수 있다. |

**생성 금지와 기존 포크 부재는 별개다.** [저장소 설정](https://docs.github.com/en/enterprise-server@3.20/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/managing-the-forking-policy-for-your-repository)과 forkingAllowed=false는 현재 허용 여부만 나타낸다. 생성 이후 줄곧 금지됐거나 이전 포크가 모두 사라졌다는 보장이 없다. 빈 목록과 0을 더해도 이 경로는 쓸 수 없다.

[인스턴스 전체 저장소 보고서](https://docs.github.com/en/enterprise-server@3.20/admin/monitoring-activity-in-your-enterprise/exploring-user-activity-in-your-enterprise/accessing-reports-for-your-instance)도 캐시될 수 있고 fork 여부만 알려 주며 부모와 원본 ID가 없다. 큐가 관리자 권한을 요청하거나 보고서를 가져오지 않는다.

## 먼저 구현할 보호 안내와 진단

현재 인증으로 접근 가능한 대상을 탐색하고 아래 절차의 부분 실패 처리와 안내를 적용한다. 비공개 원본은 확인된 보호가 있으면 켜짐과 주소, 없으면 확인 불가와 누락된 근거를 반환한다. 두 경우 모두 관련 쓰기가 없어야 이 단계가 통과한다. 공개 원본에서 기존에 허용한 작업도 회귀 검사한다. 이 단계에서는 전체 범위를 가정하는 설정이나 가짜 자료를 실제 큐에 연결하지 않는다.

## 전체 범위와 실제 읽기 범위 대조

1. 권한 밖 포크까지 포함하는 전체 수를 해당 버전이 보장하거나, 원본 소유자의 전체 읽기 보장이 현재 인증에도 빠짐없이 적용된다는 근거가 필요하다. 둘 다 없으면 아래 독립 대조 자료가 필요하다. 사용자 선언이나 설정으로 대신하지 않는다.
2. 독립 대조에는 서버가 권한과 무관하게 보장하는 최신 전체 목록이 필요하다. 같은 호스트와 원본 ID에 대해 모든 단계의 저장소 ID, 부모 ID, 전체 수, 페이지 끝과 동일 시점임을 보장하는 변경 번호를 서버에서 직접 확인해야 한다. 쓰기 직전에도 최신 변경 번호와 목록을 다시 받아 비교한다. 오래된 사본, 시점이 섞인 페이지, 검증할 수 없는 출처는 거부한다. 이는 대안의 필요 조건이며 3.20에서 그런 조회 수단은 확인하지 못했다.
3. 원본부터 각 저장소의 직접 forks를 끝까지 읽는다. 부모별 totalCount, 커서 진행과 종료, ID 중복과 순환, 원본 소속을 확인한다. 원본을 뺀 고유 수와 원본 forkCount를 맞추고 원격과 알고 있던 기준 저장소가 포함됐는지 본다. 독립 목록이 있으면 부모 관계와 ID 집합까지 일치해야 한다. 현재 인증으로 각 저장소와 관련 PR, 라벨을 모두 읽어야 통과한다.
4. 근거가 빠져도 원격, 원본, 알려진 기준 저장소와 발견한 포크를 계속 검사한다. PR과 라벨의 모든 페이지에도 같은 누락 검사를 한다. GraphQL 오류가 섞이거나 한 묶음이 실패하면 불완전으로 남기고 식별 가능한 후보를 개별 재조회한다. 독립적으로 검증된 다른 항목과 앞 페이지의 보호는 버리지 않는다. 저장소 ID, PR 번호와 주소, head 저장소와 ref, 커밋이 맞는 보호를 하나라도 확인하면 켜짐과 주소를 반환한다.
5. 보호를 못 찾고 근거가 빠졌으면 확인 불가로 알린다. 예를 들어 ‘전체 포크 수에 권한 밖 저장소가 포함되는지 확인 필요’, ‘해당 PR의 라벨 다음 페이지 조회 실패, 호출 한도 확인’처럼 조회 대상과 다시 볼 근거를 함께 남긴다. 전부 확인한 경우만 꺼짐으로 다음 머지 조건을 검사한다.

## 대조 사례

가짜 GitHub에서 같은 비공개 원본 R과 같은 인증을 두고 아래 입력을 단건과 묶음에 각각 적용한다. 독립 목록은 메모리 대역에서만 제공한다.

| 입력 | 기대 결과 |
| --- | --- |
| 최신 전체 목록이 R뿐이고 forkCount=0, 모든 관련 라벨에 보호 없음 | 꺼짐. 다른 조건도 맞으면 머지 요청 |
| 전체 목록과 순회가 모두 R → A → B이고 forkCount=2, 보호 없음 | 꺼짐. B까지 검사한 뒤 진행 |
| 위 사례에서 전체 근거만 제거하거나 생성 금지와 관리자 권한만 제시 | 확인 불가. 쓰기 없음 |
| B 누락, 같은 수의 다른 포크로 교체, 변경 번호 불일치, 일부 페이지 거절 | 보호가 없으면 확인 불가. 쓰기 없음 |
| A 조회 실패 뒤 B에서 변경할 ref를 head로 쓰는 보호 PR 발견 | 켜짐과 B의 PR 주소. 쓰기 없음 |

## 비공개 정상 머지 지원의 완료 조건

**미완료.** 위 대역 검사는 판정 규칙만 검증한다. 아래 근거를 모두 확보하는 별도 단계까지 원래 요청을 열어 둔다. 현재 작업에서는 실제 환경을 조회하거나 권한과 설정을 바꾸지 않는다.

- 해당 버전의 공식 보장과 실제 호출 경로를 제시한다. 별도로 허용된 검증 환경에서 큐가 쓰는 인증으로 버전, 조회 주체, 소유 관계와 유효 범위를 확인한 응답을 남긴다. 독립 대조를 사용하면 전체 자료의 출처와 최신성, 저장소별 실제 조회 성공을 함께 증명한다. 비밀값과 실제 식별 정보는 제거한다.
- 비공개 원본에 포크가 없는 경우와 개인 및 다른 조직에 걸친 하위 포크가 있는 경우를 각각 재현한다. 실제 전체 목록과 큐의 저장소별 PR 및 라벨 조회를 대조한다. 보호가 없고 다른 조건도 통과한 단건과 묶음에서 꺼짐 판정부터 머지 결과까지 확인한다.
- 같은 검증 환경에서 일부 포크를 읽지 못하면 확인 불가, 읽은 범위에 보호가 있으면 켜짐과 주소를 확인한다. 쓰기 직전 구성이나 권한이 달라진 경우까지 포함해 관련 요청이 나가지 않았다는 기록을 남긴다.
- 어느 근거든 빠지면 미지원으로 유지한다. 일반 인증의 보류가 정상 동작하거나 대역 검사가 통과했다는 이유로 완료 처리하지 않는다.
