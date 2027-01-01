# 비공개 원본의 포크 범위 확인

[점검 전용 PR 보호](spec.md)는 조회 계정에 보이는 목록과 실제 포크 전체가 같은지 확인한다. 저장소가 비공개라는 사실만으로 변경을 막지 않는다.

## GitHub Enterprise Server 공식 근거

| 버전 | GraphQL 저장소 문서 | 포크 권한 문서 |
| --- | --- | --- |
| 3.18 | [전체 네트워크의 포크 수](https://docs.github.com/en/enterprise-server@3.18/graphql/reference/repos#repository) | [원본 소유자는 모든 포크를 읽을 수 있음](https://docs.github.com/en/enterprise-server@3.18/pull-requests/reference/forks#important-security-considerations) |
| 3.19 | [전체 네트워크의 포크 수](https://docs.github.com/en/enterprise-server@3.19/graphql/reference/repos#repository) | [원본 소유자는 모든 포크를 읽을 수 있음](https://docs.github.com/en/enterprise-server@3.19/pull-requests/reference/forks#important-security-considerations) |
| 3.20 | [전체 네트워크의 포크 수](https://docs.github.com/en/enterprise-server@3.20/graphql/reference/repos#repository) | [원본 소유자는 모든 포크를 읽을 수 있음](https://docs.github.com/en/enterprise-server@3.20/pull-requests/reference/forks#important-security-considerations) |
| 3.21 | [전체 네트워크의 포크 수](https://docs.github.com/en/enterprise-server@3.21/graphql/reference/repos#repository) | [원본 소유자는 모든 포크를 읽을 수 있음](https://docs.github.com/en/enterprise-server@3.21/pull-requests/reference/forks#important-security-considerations) |
| 3.22 | [전체 네트워크의 포크 수](https://docs.github.com/en/enterprise-server@3.22/graphql/reference/repos#repository) | [원본 소유자는 모든 포크를 읽을 수 있음](https://docs.github.com/en/enterprise-server@3.22/pull-requests/reference/forks#important-security-considerations) |
| 3.23 | [전체 네트워크의 포크 수](https://docs.github.com/en/enterprise-server@3.23/graphql/reference/repos#repository) | [원본 소유자는 모든 포크를 읽을 수 있음](https://docs.github.com/en/enterprise-server@3.23/pull-requests/reference/forks#important-security-considerations) |

각 버전에서 `Repository.forkCount`는 전체 네트워크의 포크 수이고 `forks`는 직접 갈라진 포크 목록이다. **조회 계정이 읽지 못하는 포크까지 수에 포함하는지는 명시하지 않는다.** 따라서 계정에 보이지 않는 포크가 있을 때 수와 목록이 같아도 누락을 배제할 수 없다.

## 전체 범위를 확인할 수 있는 경우

- 같은 호스트에서 저장소 식별자와 원본 여부를 확인한다. 포크에서 시작하면 그 포크의 수를 쓰지 않고 원본까지 찾아간다. 3.20에서 `isFork=false`는 원본을 뜻한다. `isPrivate=true`에는 내부 공개 저장소도 포함되므로 공개 범위는 `visibility`로 구별한다.
- 원본 소유자가 모든 포크를 읽을 수 있다는 해당 버전의 보장을 적용하려면 실제 조회 주체가 원본 소유자임을 확인한다. 조직 소유 저장소라면 해당 조직 소유자 자격과 적용 범위를 확인한다. 저장소 관리자나 쓰기 권한만으로 대체하지 않는다.
- 조회에 쓰는 인증 수단도 다른 조직과 개인 소유 포크를 포함해 그 읽기 범위를 온전히 가져야 한다. [3.20의 토큰별 제한](https://docs.github.com/en/enterprise-server@3.20/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)과 [접근 범위](https://docs.github.com/en/enterprise-server@3.20/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)를 함께 본다. 일부 저장소만 허용하거나 조직 정책의 제한 여부를 모르면 소유자 자격만으로 통과하지 않는다. 큐가 권한을 늘리지 않는다.
- 이 조건을 충족하면 원본의 전체 수와 여러 단계의 포크를 끝까지 모은 고유 저장소 목록을 대조한다. 둘 다 0이면 원본만, 양수이면 원본과 모든 포크에서 관련 PR과 라벨을 끝까지 확인한다. 수가 같아도 알고 있던 저장소가 빠지거나 검사 중 구성원이 바뀌면 이전 결과를 쓰지 않는다.
- 소유자가 아니어도 해당 버전에서 권한 밖 포크까지 포함한다고 공식적으로 보장한 전체 수와 목록을 대조할 수 있다면 같은 기준을 적용한다. 위 표의 수 설명만으로는 이 경로를 쓸 수 없다. 버전이 불명확하면 다른 버전의 보장을 빌리지 않는다.

## 기술 설계에서 검증할 조건

소유자의 읽기 권한은 현재 큐가 쓰는 인증 수단의 접근 범위를 증명하지 않는다. 기술 설계에서는 버전, 원본 소유자와 조회 주체의 관계, 인증 수단의 유효 범위를 어떤 응답으로 자동 검증할지 밝히고 비공개 원본에서 정상 통과하는 사례를 재현해야 한다. 사용자 선언이나 설정값만으로 통과시키지 않는다. 이 문서는 지원 조건을 정하며, 실제 환경에서 이 조건을 검증할 수 있는지는 아직 확인하지 않았다.

## 단건과 묶음에서 확인할 사례

아래에서 ‘확인 불가’는 읽을 수 있는 관련 PR에서 보호를 찾지 못했을 때만 적용한다. 보호를 하나라도 확인하면 다른 조회가 실패해도 ‘켜짐’이 우선한다.

| 상황 | 기대 결과 |
| --- | --- |
| 전체 읽기 범위를 확인했고 포크가 없거나 하위 포크까지 모두 대조했으며 관련 보호 라벨이 없다 | 보호 꺼짐. 다른 조건도 통과하면 머지한다. |
| 포크 범위를 입증하지 못했지만 읽을 수 있는 닫힌 PR이 변경할 브랜치를 출발점으로 쓰며 보호 중이다 | 보호 켜짐. 해당 PR 주소를 알리고 변경을 막는다. |
| 원본인지 모르거나 관리자 권한과 REST 빈 목록, 오류 없는 GraphQL 0건만 확인했다 | 확인 불가. 원본 식별 또는 전체 읽기 범위에 필요한 근거를 알린다. |
| 조회가 거절되거나 응답에 오류가 섞였다 | 확인 불가. 실패한 조회와 다시 확인할 권한이나 호출 한도를 알린다. |
| 일부 페이지, 저장소, PR이나 라벨이 빠졌거나 검사 도중 같은 수의 다른 포크로 바뀌었다 | 확인 불가. 누락이나 변경을 알리고 전체를 다시 확인할 때까지 쓰지 않는다. |
