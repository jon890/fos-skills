#!/usr/bin/env node
// 저장소 Markdown 의 링크·앵커, 링크 없는 ADR 식별자, ADR 색인, 번호 중복, 대체된 ADR 위치를 검사하고 색인을 만든다.
//
// 왜 필요한가:
//   같은 규칙을 저장소 스크립트, docs-audit, plan 이 따로 갖고 조금씩 다르게 판정했다. 이 파일 하나가 규칙의
//   원본이다. spec, technical-design, pr-review, docs-audit 가 작성 단계에서 부르고, 작성 안내를 켠 저장소에서는
//   편집 훅 hooks/adr-write.ts 도 방금 쓴 ADR 하나에 부른다. 저장소 CI 에 사본을 두지 않는다
//   (docs/features/repo/docs-check-ownership/spec.md DECISION1, DECISION5).
//
// 사용법 (cwd: 대상 저장소 안. 루트는 git rev-parse --show-toplevel 로 찾는다)
//   node adr-docs.ts check [--adr-dir GLOB]... [--archive-dir-name NAME] [--flat] [--delete] [--index generated|ids] [--changed-since REF] [--scope PATH] [--docs-audit]
//   node adr-docs.ts write-index [--adr-dir GLOB]... [--archive-dir-name NAME] [--flat] [--delete]
//   node adr-docs.ts supersede <옛 경로> --by <새 경로> [--dry-run] [--adr-dir GLOB]... [--archive-dir-name NAME] [--flat] [--delete] [--index generated|ids]
//
// 옵션
//   --adr-dir GLOB      ADR 폴더. 저장소 루트 기준이고 `*` 는 경로 한 층만 맞춘다. 여러 번 준다 (기본 docs/adr).
//                       값이 비면 종료 코드 2 다. 맞는 폴더가 없으면 ADR 검사를 건너뛰고 링크 검사만 한다
//   --archive-dir-name NAME  각 ADR 폴더 바로 아래의 보관 폴더 이름 (기본 superseded)
//   --flat              위치 검사를 건너뛰고 색인에서는 상태만으로 구분한다
//   --delete            대체한 ADR 을 보관 폴더로 옮기지 않고 지운다. --flat, --archive-dir-name 과 함께 주면 종료 코드 2 다.
//                       오버레이 「ADR 대체 배치」 가 지운다 일 때와 같다. 인자로 준 배치가 오버레이보다 앞선다
//   --index MODE        generated: INDEX.md 가 write-index 결과와 글자까지 같아야 한다.
//                       ids (기본): 파일 이름의 식별자 집합과 INDEX.md 가 링크로 가리키는 ADR 집합만 맞춘다.
//                       INDEX.md 가 없는 폴더는 ids 에서 건너뛰고, generated 에서 INDEX_STALE 이다.
//                       generated 에서는 ADR 폴더의 INDEX.md 에 링크·식별자 검사를 하지 않는다(INDEX_STALE 이 보증한다)
//   --changed-since REF `git diff --name-status REF...HEAD` 와 작업 트리 변경(미추적 포함)을 바뀐 파일로 본다.
//                       바뀐 파일의 위반을 먼저 내고 나머지는 `PR 밖 위반:` 줄 뒤에 낸다. 종료 코드는 바뀐 쪽만 센다.
//                       색인·중복 위반은 그 ADR 폴더 안 파일이 하나라도 바뀌었으면, 깨진 링크·앵커는 링크 대상이
//                       지워졌거나 옮겨졌거나 바뀌었으면 바뀐 쪽으로 센다.
//                       BROKEN_LINK, BROKEN_ANCHOR, ADR_UNLINKED, ADR_REVISION 은 REF 와 HEAD 의 merge-base 를 임시 워크트리로 꺼내
//                       같은 검사를 돌리고, 경로·코드·대상이 같은 위반이 거기 있었으면 그 수만큼 `PR 밖 위반:` 으로 보낸다.
//                       줄 번호는 비교하지 않는다. 링크 대상을 지워 새로 깨진 링크는 기준 쪽에 없으므로 바뀐 쪽이다.
//                       고아 문서와 README 누락은 기준 커밋에 없으면 이번 변경이다. README 누락은 대상 문서가 이번 변경이어도 이번 변경이다.
//                       임시 워크트리는 서브모듈을 초기화하지 않으므로 서브모듈 안을 가리키는 깨진 링크·앵커는 비교에서 뺀다
//   --scope PATH        결과를 그 경로 아래 문서로 좁힌다. 저장소 밖이면 종료 코드 2 다. 링크 대상은 범위 밖이어도 찾는다
//   --docs-audit       docs-audit 오버레이에서 고아 문서와 README 누락 검사를 켰는지 읽는다
//   write-index 는 --index 를 받아도 항상 색인을 생성한다. 부르는 쪽이 같은 인자 묶음을 넘길 수 있게 한다.
//
// supersede: 결정 전체를 대체한다. 두 경로는 저장소 루트 기준이다. 옛 ADR 의 status 를 superseded 로 바꾸고, 대체된 부분에 새 ADR 링크가 없으면 넣는다.
//   보관 폴더가 있으면 파일 이름은 유지한 채 그 폴더로 옮긴다. --flat 이거나 오버레이가 폴더 없음이면 옮기지 않는다.
//   이미 그 보관 폴더에 있으면 한 번 더 옮기지 않는다. 보관 경로에 다른 파일이 있으면 종료 코드 2 다.
//   옮긴 파일 안의 상대 링크는 새 위치에서도 같은 파일을 가리키게 고친다.
//   다른 Markdown 링크는 대상 경로가 옛 파일일 때만 새 경로로 고친다. 링크 글이나 본문의 ADR 번호로는 찾지 않는다.
//   대상 파일은 바꾸지 않는다. 지금 결정으로 링크를 다시 거는 일은 하지 않는다.
//   코드 블록, 코드 스팬 안은 고치지 않는다.
//   --index generated 면 ADR 폴더의 INDEX.md 는 링크를 고치지 않고 write-index 결과로 다시 쓴다.
//   ids 면 색인을 새로 만들지 않고 INDEX.md 도 다른 문서처럼 링크만 고친다. 사람이 쓴 색인을 덮지 않기 위해서다.
//   --dry-run 은 `경로:줄: 코드 내용` 으로 바꿀 줄만 보이고 파일을 쓰지 않으며 check 를 돌리지 않는다.
//   실행이 끝나면 같은 ADR 옵션으로 check 를 돌리고 check 의 종료 코드를 따른다.
//   출력 줄: SUPERSEDE_STATUS, SUPERSEDE_MARKER, LINK_REWRITE, ADR_MOVE, INDEX_WRITE
//
// 지운다(--delete, 또는 오버레이가 지운다): 옛 파일을 고치거나 옮기지 않고 지운다.
//   그 파일을 가리키던 Markdown 링크는 새 ADR 로 바꾸지 않는다. `경로:줄: LINK_LEFT <링크 대상>` 으로 보인다.
//   코드 블록, 코드 스팬 안은 링크가 아니다. 지우는 파일 자신 안의 링크는 보이지 않는다.
//   지우기 전에 git 이 그 파일을 커밋과 같게 보는지 본다. 커밋에 없거나, 작업 트리나 색인이 HEAD 와 다르면 지우지 않고 종료 코드 2 다.
//   --dry-run 은 지울 파일(ADR_DELETE), 고칠 링크(LINK_LEFT), 다시 쓸 색인(INDEX_WRITE)만 보이고 파일을 쓰지 않으며 커밋 비교도 하지 않는다.
//   --index generated 면 색인을 그 파일 없이 다시 쓴다. ids 면 색인을 고치지 않고 그 안의 링크도 LINK_LEFT 로 보인다.
//   실행이 끝나면 check 를 돌린다. 남은 링크는 BROKEN_LINK 가 되어 종료 코드 1 이 될 수 있다. 문장은 사람이 고친다.
//
// check 가 지운다 일 때: status 가 superseded 또는 retired 인 ADR 은 ADR_PLACEMENT 다.
//   ADR 폴더 바로 아래 superseded/ 가 남아 있어도 ADR_PLACEMENT 다. 빈 폴더도 남긴 것이다.
//   그 폴더 안의 ADR 은 status 와 관계없이 ADR_PLACEMENT 다. 폴더 아래를 이 PR 이 고치면 위반은 이번 변경이다.
//   폴더 밖에서 일부만 대체돼 status 가 accepted 인 ADR 은 위반이 아니다. 보관 폴더로 옮기라고 하지 않는다.
//
// 오버레이 기본값: 저장소 루트의 .claude/plan-overlay.md 표에서 「ADR 폴더」, 「ADR 대체 배치」, 「ADR 색인 생성」, 「ADR 폴더 주제」 행을 읽어
//   --adr-dir, --archive-dir-name 이나 --flat 이나 --delete, --index 를 주지 않았을 때 쓴다. 인자로 준 값이 앞선다.
//   「ADR 폴더 주제」 는 인자가 없다. 행이 없으면 폴더를 가리지 않는다.
//   형식이 틀리거나 주제 폴더가 오버레이 ADR 폴더(없으면 docs/adr)와 맞지 않으면 종료 코드 2 다. 폴더가 아직 없어도 된다.
//   --adr-dir 를 주면 폴더 주제 검사는 하지 않는다.
//   「ADR 개정 방식」 도 인자가 없다. 본문을 고친다 일 때만 ADR_REVISION 을 본다. 다른 글이면 종료 코드 2 다.
//   「ADR 작성 안내」 는 작성 훅이 쓴다. 이 검사기는 한다, 하지 않는다 밖의 글을 종료 코드 2 로 알리기만 한다.
//   값의 형식은 references/monorepo.md 「오버레이가 지정하는 경로 값」 이 소유한다. 형식이 틀리면 종료 코드 2 다.
//   그래서 부르는 쪽은 보통 `check --changed-since REF` 나 `write-index` 만 적는다.
//
// 기능 폴더: check 가 같은 오버레이의 「기능 폴더 배치」, 「기능 영역」, 「기능 폴더 제외」를 feature-areas.ts 로 읽는다.
//   행이 없으면 그 검사는 하지 않는다. 형식이 틀리거나 영역 목록 파일을 읽지 못하면 종료 코드 2 다.
//   --changed-since 와 --scope 는 다른 위반과 같다. 폴더 위반은 그 아래 파일이 바뀌면 이번 변경이다.
//   기준 커밋에 없던 FEATURE_ 위반은 그 파일을 고치지 않았어도 이번 변경이다. 기준에도 있던 위반은 그 아래 파일이 바뀐 것만 이번 변경이다.
//   기준 커밋의 기능 폴더 설정이 틀리면 그때 위반은 없는 것으로 보고, 검사를 중단하지 않는다.
//
// 검사 대상: git 이 추적하거나, 추적하지 않았어도 무시하지 않는 .md 파일. 코드 블록(들여 쓴 펜스 포함)과 코드 스팬 안은 보지 않는다.
//   각주 정의(`[^1]:`)는 링크가 아니다. 저장소 안 링크 대상은 대소문자까지 맞아야 한다. 한글 조합형 차이는 NFC 로 맞춰 본다.
//   앵커는 # 제목, setext 제목, <a id|name=...> 에서 만든다.
//
// ADR 파일: ADR 폴더와 그 하위 폴더에서 이름이 아래 꼴인 .md
//   NNN-slug.md              식별자 ADR-NNN
//   ADR-YYYYMMDD-slug.md     식별자 ADR-YYYYMMDD / slug (같은 날 ADR 은 slug 로 갈린다)
//   ADR-M01-slug.md          식별자 ADR-M01 (글자가 있는 영역 꼴)
//   ADR-001-slug.md          식별자 ADR-001 (글자 없는 영역 꼴. 그 파일이 있을 때만 찾는다. 여덟 자 숫자는 날짜 꼴이다)
//   본문에서는 저장소에 있는 꼴의 식별자만 찾는다.
//
// 출력 (stdout, 위반마다 한 줄. 경로는 저장소 루트 기준, 줄 번호를 모르면 1)
//   <경로>:<줄>: BROKEN_LINK <대상>               상대 링크(이미지, 참조 정의 포함)의 대상이 없다
//   <경로>:<줄>: BROKEN_ANCHOR <대상>             #앵커 가 대상 Markdown 의 제목에 없다
//   <경로>:<줄>: ADR_UNLINKED <식별자> → 후보: a.md, b.md   링크 글 밖에 식별자를 적었다(후보가 없으면 `→ 후보 없음`).
//                                                 ADR 제목 줄과 계획서 폴더(tasks/, planNNN) 안은 보지 않는다
//   <폴더>/INDEX.md:1: INDEX_STALE ...            generated 모드에서 색인이 write-index 결과와 다르다
//   <폴더>/INDEX.md:1: INDEX_DESYNC ...           ids 모드에서 식별자 집합이 다르다
//   <경로>:1: ADR_DUPLICATE ...                   한 ADR 폴더 안에서 같은 식별자가 두 파일에 있다
//   <경로>:<줄>: ADR_PLACEMENT ...                보관 상태와 보관 폴더 위치가 맞지 않는다.
//                                                 지우는 저장소에서는 superseded, retired 인 ADR 과 남은 superseded/ 폴더다
//   <경로>:<줄>: ADR_FOLDER ...                   오버레이 「ADR 폴더 주제」 가 정한 폴더가 아니다. 있어야 할 폴더를 메시지에 적는다.
//                                                 이름과 영역 줄이 서로 다른 폴더를 가리키면 그 폴더를 함께 적는다.
//                                                 행이 없거나 칸이 비면 이 검사를 하지 않는다
//   <경로>:<줄>: ADR_REVISION ...                오버레이 「ADR 개정 방식」 이 본문을 고친다 인데 현행 ADR 에 개정 이력 줄이 있다.
//                                                 글자로 확실한 두 꼴만 본다. 굵은 글로 시작하는 목록 줄 `- **개정**: ...` 과 제목 `## 개정 이력` 이다.
//                                                 `개정`, `개정 이력` 뒤의 날짜(`개정 2026-01-02(...)`, `개정(2026-01-02)`)와 앞의 날짜(`2026-01-02 개정`)를 받는다.
//                                                 `개정 방식` 처럼 다른 말이 이어지는 줄, 문장 안의 「개정」, 코드 블록, `대체된 부분`, 보관한 ADR 은 보지 않는다
//   <폴더>:1: FEATURE_AREA ...                    기능 영역 목록에 없는 영역 폴더다. 배치를 적지 않으면 검사하지 않는다
//   <경로>:1: FEATURE_FLAT ...                    영역 없이 옛 자리에 둔 기능 폴더나 파일이다. 영역 바로 아래의 파일도 포함하고, 두 자리의 README.md 는 뺀다
//   <경로>:1: FEATURE_EXCLUDED ...                기능 폴더에 두지 않기로 한 파일이다. 그 행이 없으면 보지 않는다
//   <경로>:1: ORPHAN_DOC                        다른 Markdown 문서가 이 문서를 링크하지 않는다
//   <폴더>/README.md:1: README_MISSING <파일>     README 가 같은 폴더의 이 문서를 링크하지 않는다
//   <경로>:1: ADR_BACKLINK <식별자> ...           이 ADR 이 대체한 ADR(그쪽 `대체된 부분` 이 이 파일을 가리킨다)을 링크하지 않는다
//   stderr `경고: <경로>:<줄>: AMBIGUOUS_ANCHOR <대상> ...`   같은 이름 제목이 둘 이상인 문서의 `#제목`, `#제목-1` 링크. 종료 코드에 세지 않는다
//   stderr `경고: <경로>:<줄>: LINK_NOT_NFC <대상> ...`   링크 경로가 NFC 가 아니다. 대상 비교는 양쪽을 NFC 로 맞춰 하므로 BROKEN_LINK 와 따로 낸다. 종료 코드에 세지 않는다
//   stderr `경고: <경로>:<줄>: ADR_TITLE_JOINED ...`   ADR 제목이 「~고,」 로 결정 둘을 이었을 수 있다
//   stderr `경고: <경로>:<줄>: ADR_SUPERSEDED_REF <대상> ...`   대체된 ADR 을 링크한다. 대체한 ADR, 대체된 ADR, ADR 색인,
//                                                 CHANGELOG.md, 계획서 폴더는 보지 않는다
//   stderr `경고: <경로>:<줄>: ADR_PARTIAL_STACK ...`   현행 ADR 의 `대체된 부분` 이 서로 다른 ADR 둘 이상을 가리킨다
//     위 세 경고는 종료 코드에 세지 않는다. --changed-since 면 경고가 난 파일이나 관련 ADR 이 바뀐 것만 낸다.
//     판정 기준은 technical-design 의 adr-rules.md 「한 ADR 에 관심사 하나」 와 「대체와 이동」 이 소유한다
//   stderr `경고: <경로>:<줄>: ADR_POLICY_TYPE ...`   --changed-since 기준에 없던(새로 더한) 현행 ADR 의 decision-type 이 domain-policy 다.
//     종료 코드에 세지 않는다. 기존 ADR 과 --changed-since 없는 실행은 보지 않는다. 기준은 adr-rules.md 「결정 종류와 관심 영역」 이 소유한다
//   stderr `경고: <경로>:1: ADR_TYPE_MISSING ...`   그 새 ADR 에 decision-type 이 없다. 종료 코드에 세지 않는다
//   stderr `경고: <경로>:<줄>: ADR_NOT_RECORD ...`   그 새 ADR 의 제목이나 결정 줄에 adr-rules.md 「남길 조건」 표의 문구 조각이 들어 있다.
//     본문 전체는 보지 않는다. 표에 적힌 문구만 맞춘다. 양식 검사가 이미 막는 빠진 항목은 다시 알리지 않는다.
//     종료 코드에 세지 않는다. 기존 ADR 과 --changed-since 없는 실행은 보지 않는다
//   stderr `경고: <경로>:1: NOT_UTF8 ...`   UTF-8 이 아니어서 제대로 읽지 못한 문서다. 놓친 위반이 있을 수 있다. 종료 코드에 세지 않는다
//   --changed-since 면 바뀐 문서의 양식도 본다. FORM_ 으로 시작하는 위반과 경고의 뜻은 doc-forms.ts 머리 주석에 있다
//   stderr 마지막 줄: `검사한 Markdown: N개, ADR 폴더: M개`
//
// 앵커 슬러그: GitHub 규칙. 제목에서 링크는 글만, 코드 스팬은 백틱을 뺀 글만 남기고 소문자로 바꾼 뒤
//   \p{L}\p{N}\p{M}, 공백, _, - 밖의 문자를 지우고 공백을 - 로 바꾼다. 같은 슬러그가 다시 나오면 -1, -2 를 붙인다.
//
// 색인 (write-index): ADR 폴더마다 INDEX.md 를 「현행」·「대체됨」 두 표로 쓴다. 열은 번호, 결정, 상태, 대체 관계다.
//   `- **영역**: `board`` 처럼 영역을 적은 ADR 이 폴더에 하나라도 있으면 번호 뒤에 영역 열을 더한다. 영역이 없는 ADR 은 `-` 로 적는다.
//   status 가 superseded 또는 retired 이거나 보관 폴더에 있으면 「대체됨」이다. 대체 관계는 `- **대체된 부분**:` 항목 안의 링크 가운데
//   링크 글에 ADR 식별자가 들어 있고 대상이 ADR 파일인 것이며, 같은 ADR 폴더의 대상은 링크 글이 아니라 대상 파일의 식별자를 적는다.
//   다른 ADR 폴더의 대상은 링크 글에 식별자와 접두가 같이 있으면 그 글을, 아니면 폴더 이름(끝의 adr, docs 를 뗀 마지막 층, 루트면 root)을 식별자 앞에 붙인다.
//   결정 칸은 ADR 제목이고 제목 안 링크는 링크 글만 옮긴다(링크 기준 폴더가 달라 깨진다).
//   내용이 같으면 파일을 다시 쓰지 않는다. check 는 어떤 파일도 쓰지 않는다.
//
// 종료 코드
//   0  위반 없음 (write-index 는 썼거나 쓸 것이 없었다. supersede 의 --dry-run 도 0)
//   1  위반 있음 (--changed-since 면 바뀐 쪽 위반만 센다. supersede 는 파일을 쓴 뒤 check 가 위반이면 1)
//   2  실행하지 못했다. 인자 오류, git 저장소 밖, 기준 ref 를 읽지 못함, 읽기·쓰기 실패, write-index 할 폴더가 없음,
//      supersede 경로가 ADR 이 아님, 옛 경로와 새 경로가 같음, 보관 경로에 이미 파일이 있음,
//      supersede 가 고칠 문서가 UTF-8 이 아님(쓰면 글자가 깨져 아무것도 쓰지 않는다),
//      --delete 를 --flat 이나 --archive-dir-name 과 함께 줌, 지울 파일이 커밋과 다름

import { isUtf8 } from "node:buffer"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix, relative, resolve, sep } from "node:path"
import { type AdrKind, type AdrName, dirMatchesAdrGlob, matchGlobSegment, parseAdrName, WRITE_GUIDE_ROW, writeGuideOn } from "./adr-paths.ts"
import { checkForms, type FormResult, kindByPath } from "./doc-forms.ts"
import { isMain, spawnSync, withoutComments, write } from "./io.ts"
import {
  anchorInfo,
  BOM,
  bracketEnds,
  decode,
  documentLinkTargets,
  hiddenFlags,
  inlineDestination,
  inlineLinks,
  linksOf,
  prose,
  REFERENCE_DEF,
  referenceKey,
  replaceLinks,
  splitLocal,
  unescapeMarkdown,
} from "./markdown-text.ts"
import { searchOrder } from "./overlay_paths.ts"
import { checkFeatureAreas, FeatureConfigError } from "./feature-areas.ts"
import { cell as overlayCell, codes, targets } from "./overlay_values.ts"

export { type AdrKind, type AdrName, dirMatchesAdrGlob, parseAdrName } from "./adr-paths.ts"
export { anchorsOf, prose, slugify } from "./markdown-text.ts"

export type IndexMode = "generated" | "ids"
export type Options = {
  command: "check" | "write-index" | "supersede"
  adrDirs: string[]
  archiveDirName?: string
  flat: boolean
  // 대체한 ADR 을 보관하지 않고 지운다. flat, archiveDirName 과 함께 true 가 되지 않는다
  delete: boolean
  index: IndexMode
  changedSince?: string
  scope?: string
  docsAudit?: boolean
  // 기준 커밋 비교에서만 쓴다. 기능 폴더 설정이 틀리면 그 위반은 없는 것으로 보고 검사를 이어 간다
  ignoreBadFeatureConfig?: boolean
  dryRun?: boolean
  supersede?: { from: string; by: string }
  // 루트 plan 오버레이의 「ADR 폴더 주제」. 비어 있으면 폴더를 가리지 않는다
  folderTopics: FolderTopic[]
  // 루트 plan 오버레이의 「ADR 개정 방식」 이 본문을 고친다 인가. true 면 개정 이력 줄이 위반이다
  reviseInPlace: boolean
}
export type AdrFile = AdrName & { path: string; dir: string }
export type Violation = {
  path: string
  line: number
  code: string
  message: string
  // --changed-since 의 귀속에 쓴다
  adrDir?: string
  target?: string
}

export class UsageError extends Error {}

const DEFAULT_ARCHIVE_DIR_NAME = "superseded"

// 인자로 주지 않은 값의 기본이다. 루트 plan 오버레이에서 읽는다(readOverlayDefaults)
// 이름 규칙은 슬러그 앞부분, 영역 규칙은 `- **영역**:` 줄의 값 하나다. dir 은 저장소 루트 기준 ADR 폴더다
export type FolderTopic = { kind: "name" | "area"; key: string; dir: string }
export type ArgDefaults = { adrDirs?: string[]; archiveDirName?: string; flat?: boolean; delete?: boolean; index?: IndexMode; folderTopics?: FolderTopic[]; reviseInPlace?: boolean }

function checkArchiveName(name: string, from: string) {
  if (!name.trim() || name === "." || name === ".." || /[/\\]/.test(name)) throw new UsageError(`${from} 에는 폴더 이름 한 층을 적는다: ${name}`)
  return name
}

export function parseArgs(argv: string[], defaults: ArgDefaults = {}): Options {
  const [command, ...rest] = argv
  if (command !== "check" && command !== "write-index" && command !== "supersede") {
    throw new UsageError(`하위 명령은 check, write-index, supersede 다: ${command ?? "(없음)"}`)
  }
  const opts: Options = { command, adrDirs: [], flat: false, delete: false, index: "ids", folderTopics: defaults.folderTopics ?? [], reviseInPlace: defaults.reviseInPlace ?? false }
  let adrDirGiven = false
  let archiveNameGiven = false
  let flatGiven = false
  let deleteGiven = false
  let indexGiven = false
  const positionals: string[] = []
  let byPath: string | undefined
  const value = (i: number, name: string) => {
    const v = rest[i]
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${name} 에 값이 없다`)
    return v
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === "--adr-dir") {
      const dir = value(++i, arg)
      if (!dir.trim()) throw new UsageError(`${arg} 에 폴더가 없다`)
      opts.adrDirs.push(dir)
      adrDirGiven = true
    } else if (arg === "--archive-dir-name") {
      opts.archiveDirName = checkArchiveName(value(++i, arg), arg)
      archiveNameGiven = true
    } else if (arg === "--flat") {
      opts.flat = true
      flatGiven = true
    } else if (arg === "--delete") {
      opts.delete = true
      deleteGiven = true
    } else if (arg === "--index") {
      const mode = value(++i, arg)
      if (mode !== "generated" && mode !== "ids") throw new UsageError(`--index 는 generated 나 ids 다: ${mode}`)
      opts.index = mode
      indexGiven = true
    } else if (arg === "--changed-since" && command === "check") opts.changedSince = value(++i, arg)
    else if (arg === "--scope" && command === "check") opts.scope = value(++i, arg)
    else if (arg === "--docs-audit" && command === "check") opts.docsAudit = true
    else if (arg === "--dry-run" && command === "supersede") opts.dryRun = true
    else if (arg === "--by" && command === "supersede") byPath = value(++i, arg)
    else if (command === "supersede" && !arg.startsWith("-")) positionals.push(arg)
    else throw new UsageError(`모르는 옵션: ${arg}`)
  }
  // 값마다 따로 정한다. 인자로 준 값이 오버레이보다 앞서고, 둘 다 없으면 기본값이다
  if (deleteGiven && (flatGiven || archiveNameGiven)) throw new UsageError("--delete 는 --flat 이나 --archive-dir-name 과 함께 쓸 수 없다")
  if (opts.adrDirs.length === 0) opts.adrDirs.push(...(defaults.adrDirs?.length ? defaults.adrDirs : ["docs/adr"]))
  // 주제 폴더는 인자가 아니라 오버레이의 ADR 폴더와 맞춘다. 그 행이 없으면 기본 docs/adr 이다
  const topicGlobs = defaults.adrDirs?.length ? defaults.adrDirs : ["docs/adr"]
  for (const topic of opts.folderTopics) {
    if (topicGlobs.some((glob) => dirMatchesAdrGlob(topic.dir, glob))) continue
    throw new UsageError(`${PLAN_OVERLAY} 의 ADR 폴더 주제 폴더는 ADR 폴더와 맞지 않는다: ${topic.dir}`)
  }
  // --adr-dir 는 이번 실행에서 볼 폴더만 바꾼다. 폴더 주제 검사는 하지 않는다
  if (adrDirGiven) opts.folderTopics = []
  if (!deleteGiven && !flatGiven && !archiveNameGiven) {
    if (defaults.delete) opts.delete = true
    else if (defaults.flat) opts.flat = true
    else if (defaults.archiveDirName) opts.archiveDirName = defaults.archiveDirName
  }
  if (!indexGiven && defaults.index) opts.index = defaults.index
  if (command === "supersede") {
    if (positionals.length !== 1) throw new UsageError("supersede 는 옛 ADR 경로 하나가 필요하다")
    if (!byPath) throw new UsageError("supersede 는 --by 로 새 ADR 경로가 필요하다")
    opts.supersede = { from: positionals[0], by: byPath }
  }
  return opts
}

const PLAN_OVERLAY = ".claude/plan-overlay.md"

// 루트 plan 오버레이의 「ADR 폴더」, 「ADR 대체 배치」, 「ADR 색인 생성」, 「ADR 폴더 주제」 를 인자 기본값으로 읽는다.
// 값의 뜻과 형식은 references/monorepo.md 의 「오버레이가 지정하는 경로 값」 이 소유한다.
// 검사가 저장소 전체를 보므로 하위 프로젝트 오버레이는 읽지 않는다. 파일이나 행이 없으면 그 값은 비워 둔다
export function readOverlayDefaults(root: string): ArgDefaults {
  const file = join(root, PLAN_OVERLAY)
  if (!isFile(file)) return {}
  const text = readFileSync(file, "utf8")
  const row = (name: string) => {
    const v = overlayCell(text, name)
    return v && v.trim() ? v.trim() : null
  }
  const found: ArgDefaults = {}
  const dirs = row("ADR 폴더")
  if (dirs) {
    const bare = dirs
      .replace(/`[^`]*`/g, " ")
      .split(/[\s,]+/)
      .filter(Boolean)
    // 백틱이 하나도 없고 폴더가 하나면 그 글을 폴더로 쓴다. 여럿이거나 백틱과 맨 경로가 섞이면 맨 경로를 알린다.
    if ((dirs.includes("`") && bare.length > 0) || (!dirs.includes("`") && /[\s,]/.test(dirs))) {
      throw new UsageError(`${PLAN_OVERLAY} 의 ADR 폴더는 폴더마다 백틱으로 감싸 적는다: ${bare.join(", ")}`)
    }
    found.adrDirs = codes(dirs)
  }
  const archive = row("ADR 대체 배치")
  if (archive) {
    // 지운다는 폴더 이름이 아니다. 칸 전체가 그 낱말일 때만 파일을 지운다
    if (archive.replace(/`/g, "").trim() === "지운다") found.delete = true
    else if (archive.includes("폴더 없음")) found.flat = true
    else {
      const named = [...archive.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim().replace(/\/+$/, ""))
      if (named.length !== 1) throw new UsageError(`${PLAN_OVERLAY} 의 ADR 대체 배치는 \`<폴더>/\` 폴더, 폴더 없음, 지운다 가운데 하나로 적는다: ${archive}`)
      found.archiveDirName = checkArchiveName(named[0], `${PLAN_OVERLAY} 의 ADR 대체 배치`)
    }
  }
  const index = row("ADR 색인 생성")?.replace(/`/g, "").trim()
  if (index) {
    if (index.startsWith("한다")) found.index = "generated"
    else if (index.startsWith("하지 않는다")) found.index = "ids"
    else throw new UsageError(`${PLAN_OVERLAY} 의 ADR 색인 생성은 한다나 하지 않는다로 적는다: ${index}`)
  }
  const topics = row("ADR 폴더 주제")
  if (topics) found.folderTopics = parseFolderTopics(topics)
  const revision = row("ADR 개정 방식")?.replace(/`/g, "").trim()
  if (revision) {
    if (revision !== "본문을 고친다") throw new UsageError(`${PLAN_OVERLAY} 의 ADR 개정 방식은 본문을 고친다로 적거나 비운다: ${revision}`)
    found.reviseInPlace = true
  }
  // 켰는지는 작성 훅이 읽는다. 여기서는 잘못 적은 값을 알린다. 훅은 잘못 적은 값에 말없이 끝난다
  const guide = row(WRITE_GUIDE_ROW)
  if (writeGuideOn(guide) === null) throw new UsageError(`${PLAN_OVERLAY} 의 ${WRITE_GUIDE_ROW}는 한다나 하지 않는다로 적는다: ${guide}`)
  return found
}

// 규칙마다 `이름` 또는 `영역`, 백틱으로 감싼 글, 백틱으로 감싼 폴더다. 칸 전체가 이 꼴이 아니면 형식 오류다
const TOPIC_RULE = /(이름|영역)\s+`([^`]+)`\s+`([^`]+)`/g
const TOPIC_KEY = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u

export function parseFolderTopics(cell: string): FolderTopic[] {
  const text = cell.trim()
  const topics: FolderTopic[] = []
  const seen = new Set<string>()
  let cursor = 0
  for (const match of text.matchAll(TOPIC_RULE)) {
    const at = match.index ?? 0
    if (text.slice(cursor, at).trim() !== "") break
    const kind = match[1] === "이름" ? "name" : "area"
    const key = match[2].trim()
    const dir = match[3].trim().replace(/\/+$/, "")
    const id = `${kind}:${key}`
    if (!TOPIC_KEY.test(key) || seen.has(id) || !isRepoDir(dir)) break
    seen.add(id)
    topics.push({ kind, key, dir })
    cursor = at + match[0].length
  }
  if (topics.length === 0 || text.slice(cursor).trim() !== "") {
    throw new UsageError(`${PLAN_OVERLAY} 의 ADR 폴더 주제는 이름 또는 영역 다음에 백틱으로 감싼 글과 폴더를 규칙마다 적는다: ${text}`)
  }
  return topics
}

// 저장소 루트 기준의 구체적 폴더다. glob, 절대 경로, 상위 폴더는 받지 않는다
function isRepoDir(dir: string) {
  if (!dir || dir.startsWith("/") || dir.includes("\\") || dir.includes("*")) return false
  return dir.split("/").every((part) => part !== "" && part !== "." && part !== "..")
}

// ---------- ADR 식별자 ----------

// 저장소에 있는 꼴만 찾는 식별자 정규식. 없으면 null.
// shapes 를 주면 영역 파일을 글자 있는 꼴과 글자 없는 꼴로 가른다. 없으면 영역은 글자 있는 꼴만 찾는다.
export function idPattern(kinds: Set<AdrKind>, shapes?: { bareArea?: boolean; letterArea?: boolean }): string | null {
  const parts: string[] = []
  if (kinds.has("date")) parts.push(String.raw`ADR-\d{8}(?:\s*/\s*[A-Za-z0-9][A-Za-z0-9_-]*)?`)
  if (shapes ? shapes.letterArea : kinds.has("area")) parts.push(String.raw`ADR-[A-Za-z]+\d+`)
  // 번호 꼴이 이미 `ADR-숫자` 를 찾는다. 여덟 자 숫자는 날짜 꼴이라 글자 없는 영역으로 보지 않는다.
  if (shapes?.bareArea && !kinds.has("number")) parts.push(String.raw`ADR-(?!\d{8}(?!\d))\d+`)
  if (kinds.has("number")) parts.push(String.raw`ADR-\d+`)
  if (parts.length === 0) return null
  return String.raw`(?<![\w-])(?:${parts.join("|")})(?![A-Za-z0-9])`
}

function idShapes(adrs: { kind: AdrKind; id: string }[]) {
  return {
    letterArea: adrs.some((adr) => adr.kind === "area" && /^ADR-[A-Za-z]+\d+$/.test(adr.id)),
    bareArea: adrs.some((adr) => adr.kind === "area" && /^ADR-\d+$/.test(adr.id)),
  }
}

function normalizeId(raw: string) {
  return raw.replace(/\s*\/\s*/, " / ")
}

// 링크 글에서 찾은 식별자가 그 ADR 을 가리키는가. 날짜만 적었으면 같은 날의 ADR 모두다.
function matchesId(adr: AdrFile, id: string) {
  return adr.id === id || (adr.kind === "date" && adr.date === id)
}

// 계획서 폴더: 경로 조각이 tasks 이거나 docs-audit 의 static_check.ts 의 PLAN_DIR 꼴(하위 프로젝트 접두 포함)
const PLAN_DIR = /^(?:[A-Za-z0-9]+-)?plan[-_]?\d{2,}(?:-.*)?$/

export function inPlanDir(path: string) {
  return path
    .split("/")
    .slice(0, -1)
    .some((part) => part === "tasks" || PLAN_DIR.test(part))
}

// ---------- 저장소 ----------

function git(root: string, args: string[]) {
  const done = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (done.error || done.status !== 0) return null
  return done.stdout
}

// git 이 그 파일을 커밋과 같게 보는가. 커밋에 없으면 지울 내용이 아직 이력에 없다.
// diff 는 추적하지 않는 파일을 비교하지 않으므로 커밋 존재는 따로 본다.
// 글자로 비교하면 잘못된 바이트가 같은 대체 문자로 보여 커밋에 없는 수정을 지운다. git 의 비교를 쓴다.
function committedSame(root: string, path: string) {
  if (git(root, ["cat-file", "-e", `HEAD:${path}`]) === null) return false
  if (git(root, ["diff", "--quiet", "HEAD", "--", path]) === null) return false
  return git(root, ["diff", "--quiet", "--cached", "HEAD", "--", path]) !== null
}

function isDir(path: string) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// 심볼릭 링크는 가리키는 문서가 따로 검사된다
function isPlainFile(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

function isFile(path: string) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// `*` 한 층만 맞추는 glob 을 폴더 목록으로 푼다.
export function expandDirGlob(root: string, glob: string): string[] {
  const parts = glob.split("/").filter((p) => p && p !== ".")
  let current = [""]
  for (const part of parts) {
    const next: string[] = []
    for (const base of current) {
      if (!part.includes("*")) {
        next.push(base ? `${base}/${part}` : part)
        continue
      }
      let names: string[] = []
      try {
        names = readdirSync(join(root, base)).sort()
      } catch {
        continue
      }
      for (const name of names) if (matchGlobSegment(name, part) && !name.startsWith(".")) next.push(base ? `${base}/${name}` : name)
    }
    current = next
  }
  return current.filter((p) => p && isDir(join(root, p)))
}

function rel(root: string, abs: string) {
  return relative(root, abs).split(sep).join("/")
}

type Repo = {
  root: string
  markdown: string[]
  adrDirs: string[]
  adrs: AdrFile[]
  text: Map<string, string>
  // read 가 읽은 문서 가운데 UTF-8 이 아닌 것
  notUtf8: Set<string>
  dirs: Map<string, Set<string>>
}

function loadRepo(root: string, globs: string[]): Repo {
  const listed = git(root, ["ls-files", "-co", "--exclude-standard", "-z"])
  if (listed === null) throw new Error("git ls-files 를 읽지 못했다")
  const markdown = [...new Set(listed.split("\0"))].filter((p) => p.endsWith(".md") && isFile(join(root, p))).sort()
  const adrDirs = [...new Set(globs.flatMap((g) => expandDirGlob(root, g)))].sort()
  const adrs: AdrFile[] = []
  for (const path of markdown) {
    // 폴더가 겹치면 가장 깊은 ADR 폴더에 둔다
    const dir = adrDirs.filter((d) => path.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0]
    if (!dir) continue
    const parsed = parseAdrName(posix.basename(path))
    if (parsed) adrs.push({ ...parsed, path, dir })
  }
  return { root, markdown, adrDirs, adrs, text: new Map(), notUtf8: new Set(), dirs: new Map() }
}

function read(repo: Repo, path: string) {
  let text = repo.text.get(path)
  if (text === undefined) {
    const bytes = readFileSync(join(repo.root, path))
    if (!isUtf8(bytes)) repo.notUtf8.add(path)
    text = bytes.toString("utf8")
    repo.text.set(path, text)
  }
  return text
}

// ---------- ADR 메타데이터와 색인 ----------

const STATUS = /^- \*\*status\*\*:\s*`([^`]+)`/
const REPLACED_PART = /^- \*\*대체된 부분\*\*:/
const AREA = /^- \*\*영역\*\*:\s*(\S.*?)\s*$/
const DECISION = /^- \*\*결정\*\*:\s*(\S.*?)\s*$/
const DECISION_TYPE = /^- \*\*decision-type\*\*:\s*`?([\w-]+)`?/

export type AdrMeta = {
  title: string
  titleLine: number
  area: string | null
  areaLine: number
  status: string
  statusLine: number
  decision: string | null
  decisionLine: number
  decisionType: string | null
  decisionTypeLine: number
  replacedBy: { adr: AdrFile; text: string }[]
}

function metaOf(repo: Repo, adr: AdrFile, byPath: Map<string, AdrFile>): AdrMeta {
  const lines = prose(read(repo, adr.path), false)
  let title: string | null = null
  let titleLine = 1
  let status: string | null = null
  let statusLine = 1
  let decisionType: string | null = null
  let decisionTypeLine = 1
  let decision: string | null = null
  let decisionLine = 1
  let area: string | null = null
  let areaLine = 1
  const replacedBy: { adr: AdrFile; text: string }[] = []
  let inReplaced = false
  const replaced: string[] = []
  const flushReplaced = () => {
    if (replaced.length === 0) return
    // 코드 스팬 안 링크는 링크가 아니다. 링크 글은 문단 안에서 여러 줄일 수 있다.
    const visible = replaced.join("\n").replace(/(`+)[\s\S]*?\1/g, (all) => all.replace(/[^\n]/g, ""))
    for (const l of inlineLinks(visible)) {
      if (!/ADR-[A-Za-z]*\d/.test(l.text)) continue
      const local = splitLocal(l.target)
      if (!local || !local[0]) continue
      const target = byPath.get(rel(repo.root, resolve(repo.root, posix.dirname(adr.path), local[0])))
      if (target && !replacedBy.some((x) => x.adr === target)) replacedBy.push({ adr: target, text: l.text.replace(/\s+/g, " ").trim() })
    }
    replaced.length = 0
  }
  lines.forEach((line, i) => {
    if (title === null) {
      const h = /^ {0,3}#{1,2}\s+ADR-[^:]*:\s*(.+?)\s*$/.exec(line)
      // 제목 안 링크는 ADR 파일 기준 경로라 색인 자리에서 깨진다. 링크 글만 옮긴다
      if (h) {
        title = replaceLinks(h[1], (l) => l.text)
        titleLine = i + 1
      }
    }
    if (status === null) {
      const s = STATUS.exec(line)
      if (s) {
        status = s[1]
        statusLine = i + 1
      }
    }
    if (area === null) {
      const found = AREA.exec(line)
      if (found) {
        area = found[1].replaceAll("`", "")
        areaLine = i + 1
      }
    }
    if (decision === null) {
      const found = DECISION.exec(line)
      if (found) {
        decision = found[1]
        decisionLine = i + 1
      }
    }
    if (decisionType === null) {
      const d = DECISION_TYPE.exec(line)
      if (d) {
        decisionType = d[1]
        decisionTypeLine = i + 1
      }
    }
    if (REPLACED_PART.test(line)) inReplaced = true
    else if (line.startsWith("- ") || /^#{1,6}\s/.test(line)) inReplaced = false
    // 빈 줄 뒤 들여쓰지 않은 문단은 목록 항목 밖이다
    else if (i > 0 && lines[i - 1].trim() === "" && /^\S/.test(line)) inReplaced = false
    if (!inReplaced || line.trim() === "") {
      flushReplaced()
      return
    }
    replaced.push(line)
  })
  flushReplaced()
  return { title: title ?? "제목 확인 필요", titleLine, area, areaLine, status: status ?? "accepted", statusLine, decision, decisionLine, decisionType, decisionTypeLine, replacedBy }
}

const INDEX_HEAD = "# ADR 목록\n\n결정이 필요하면 이 목록을 먼저 읽고 필요한 파일만 연다. 이 파일은 plan 스킬의 `adr-docs.ts write-index` 가 만든다. 직접 고치지 않는다.\n"

function cell(text: string) {
  return text.replace(/\|/g, "\\|")
}

// label 이 있으면 번호 대신 그 글을 적는다(다른 ADR 폴더의 ADR 이라 접두가 필요한 경우)
export type IndexRow = { id: string; link: string; title: string; area?: string | null; status: string; inArchive?: boolean; replacedBy: { id: string; link: string; label?: string }[] }

function isArchiveStatus(status: string) {
  return status === "superseded" || status === "retired"
}

function archivePrefix(dir: string, opts: Options) {
  return `${dir}/${opts.archiveDirName ?? DEFAULT_ARCHIVE_DIR_NAME}/`
}

// 지우는 저장소는 보관 폴더를 올바른 자리로 보지 않는다. 폴더가 남아 있으면 그 자체가 위반이다
function placedInArchive(path: string, dir: string, opts: Options) {
  return !opts.flat && !opts.delete && path.startsWith(archivePrefix(dir, opts))
}

export function renderIndex(rows: IndexRow[]): string {
  const areas = rows.some((r) => r.area)
  const table = (items: IndexRow[]) => {
    if (items.length === 0) return "없음\n"
    const body = items.map((r) => {
      const relation = r.replacedBy.map((x) => `[${cell(x.label ?? x.id)}](${x.link})`).join(", ") || "-"
      return `| [${r.id}](${r.link}) |${areas ? ` ${cell(r.area ?? "-")} |` : ""} ${cell(r.title)} | ${cell(r.status)} | ${relation} |\n`
    })
    return `| 번호 |${areas ? " 영역 |" : ""} 결정 | 상태 | 대체 관계 |\n| --- |${areas ? " --- |" : ""} --- | --- | --- |\n${body.join("")}`
  }
  const archived = (row: IndexRow) => isArchiveStatus(row.status) || row.inArchive
  const current = rows.filter((r) => !archived(r))
  const superseded = rows.filter(archived)
  return `${INDEX_HEAD}\n## 현행\n\n${table(current)}\n## 대체됨\n\n${table(superseded)}`
}

function linkFrom(dir: string, path: string) {
  return posix.relative(dir, path).split("/").map(encodeLinkPart).join("/")
}

function encodeLinkPart(part: string) {
  // %, #, ? 는 파일 이름이면 인코딩한다. 그대로 두면 앵커나 쿼리 구분자로 읽힌다
  return part.replace(/[ ()<>%#?]/g, (c) => encodeURIComponent(c))
}

function byName(a: AdrFile, b: AdrFile) {
  const x = posix.basename(a.path)
  const y = posix.basename(b.path)
  return x < y ? -1 : x > y ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

// ADR 폴더를 가리키는 이름: 끝의 adr, docs 를 떼고 남은 마지막 층. 저장소 루트면 root
function folderName(dir: string) {
  const parts = dir.split("/")
  if (parts[parts.length - 1] === "adr") parts.pop()
  if (parts[parts.length - 1] === "docs") parts.pop()
  return parts[parts.length - 1] || "root"
}

// 다른 ADR 폴더의 ADR 은 번호만으로 어느 것인지 모른다. 링크 글에 접두가 있으면 그 글을, 없으면 폴더 이름을 붙인다
function relationLabel(dir: string, target: AdrFile, text: string) {
  if (target.dir === dir) return undefined
  if (text.includes(target.id) && text !== target.id && !/[[\]]/.test(text)) return text
  return `${folderName(target.dir)} ${target.id}`
}

function indexFor(repo: Repo, dir: string, metas: Map<string, AdrMeta>, opts: Options) {
  const rows = repo.adrs
    .filter((a) => a.dir === dir)
    .sort(byName)
    .map((adr) => {
      const meta = metas.get(adr.path)!
      return {
        id: adr.id,
        link: linkFrom(dir, adr.path),
        title: meta.title,
        area: meta.area,
        status: meta.status,
        inArchive: placedInArchive(adr.path, dir, opts),
        replacedBy: meta.replacedBy.map((t) => ({ id: t.adr.id, link: linkFrom(dir, t.adr.path), label: relationLabel(dir, t.adr, t.text) })),
      }
    })
  return renderIndex(rows)
}

// ---------- 검사 ----------

// 디렉터리 항목과 링크 조각을 둘 다 NFC 로 맞춰 비교한다. 대소문자는 그대로 가린다.
// macOS 는 한글 파일 이름을 조합형(NFD)으로 돌려줄 수 있어, 원문 그대로 비교하면 같은 이름을 다른 이름으로 본다.
export function hasEntry(names: Set<string>, part: string) {
  return names.has(part.normalize("NFC"))
}

// 저장소 안 경로는 조각마다 실제 이름과 대소문자까지 맞춘다. macOS 는 대소문자를 가리지 않아
// existsSync 만 보면 GitHub 에서 깨지는 링크를 통과시킨다. 저장소 밖은 existsSync 로 본다.
function existsExact(repo: Repo, abs: string) {
  if (!existsSync(abs)) return false
  const relPath = relative(repo.root, abs)
  if (!relPath || relPath.startsWith("..")) return true
  let dir = repo.root
  for (const part of relPath.split(sep)) {
    let names = repo.dirs.get(dir)
    if (!names) {
      try {
        names = new Set(readdirSync(dir).map((name) => name.normalize("NFC")))
      } catch {
        names = new Set()
      }
      repo.dirs.set(dir, names)
    }
    if (!hasEntry(names, part)) return false
    dir = join(dir, part)
  }
  return true
}

function checkLinks(repo: Repo, path: string, lines: string[], anchors: Map<string, Set<string>>, warnings: string[] = [], ambiguous: Map<string, Set<string>> = new Map()): Violation[] {
  const out: Violation[] = []
  for (const link of linksOf(lines)) {
    const local = splitLocal(link.target)
    if (!local) continue
    const [file, anchor] = local
    let targetPath = path
    if (file && file !== file.normalize("NFC")) warnings.push(`${path}:${link.line}: LINK_NOT_NFC ${link.target} (링크 경로가 조합형(NFD) 글자를 담았다. 완성형(NFC)으로 고쳐 쓴다)`)
    if (file) {
      const abs = resolve(repo.root, posix.dirname(path), file)
      targetPath = rel(repo.root, abs)
      if (!existsExact(repo, abs)) {
        out.push({ path, line: link.line, code: "BROKEN_LINK", message: link.target, target: targetPath })
        continue
      }
      if (!anchor || !targetPath.endsWith(".md") || !isFile(abs)) continue
      // `file.md?plain=1#L3` 은 제목이 아니라 GitHub 가 보여주는 줄이다. 쿼리가 없으면 `#L3` 도 제목으로 본다.
      if (link.target.includes("?") && /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/i.test(anchor)) continue
    } else if (!anchor) continue
    let set = anchors.get(targetPath)
    if (!set) {
      let info = { found: new Set<string>(), ambiguous: new Set<string>() }
      try {
        info = anchorInfo(readFileSync(join(repo.root, targetPath), "utf8"))
      } catch {
        // 읽지 못하면 앵커가 없는 문서로 본다
      }
      set = info.found
      anchors.set(targetPath, set)
      ambiguous.set(targetPath, info.ambiguous)
    }
    const key = decode(anchor).toLowerCase()
    if (!set.has(key)) out.push({ path, line: link.line, code: "BROKEN_ANCHOR", message: link.target, target: targetPath })
    else if (ambiguous.get(targetPath)?.has(key))
      warnings.push(`${path}:${link.line}: AMBIGUOUS_ANCHOR ${link.target} (${targetPath} 에 같은 이름의 제목이 둘 이상이다. 제목을 고치거나 <a id> 를 둔다)`)
  }
  return out
}

// 참조한 문서와 공유하는 상위 폴더가 긴 후보를 앞에 둔다.
function commonDepth(a: string, b: string) {
  const x = a.split("/")
  const y = b.split("/")
  let n = 0
  while (n < x.length && n < y.length && x[n] === y[n]) n++
  return n
}

// 문단 안의 바깥 인라인 링크를 지운다. 줄 수와 줄바꿈은 남긴다. 안쪽 링크는 바깥을 지울 때 함께 빠진다.
function blankOuterLinks(lines: string[]) {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].trim() === "") {
      out.push(lines[i])
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && lines[j + 1].trim() !== "") j++
    const text = lines.slice(i, j + 1).join("\n")
    let blank = ""
    let at = 0
    for (const link of inlineLinks(text)) {
      if (link.start < at) continue
      blank += text.slice(at, link.start) + text.slice(link.start, link.end).replace(/[^\n]/g, "")
      at = link.end
    }
    out.push(...(blank + text.slice(at)).split("\n"))
    i = j + 1
  }
  return out
}

// 정의가 있는 참조 링크를 문단 전체에서 지운다. 줄이 나뉜 라벨도 정의와 같은 키로 본다.
// 정의 줄의 대괄호는 링크가 아니다. 지우면 경로의 ADR 번호가 링크 없는 번호로 남는다.
function blankDefinedRefs(lines: string[], defs: Set<string>): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].trim() === "" || REFERENCE_DEF.exec(lines[i])) {
      out.push(lines[i])
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && lines[j + 1].trim() !== "" && !REFERENCE_DEF.exec(lines[j + 1])) j++
    const text = lines.slice(i, j + 1).join("\n")
    const ends = bracketEnds(text)
    const spans: [number, number][] = []
    for (const [start, end] of [...ends].sort((a, b) => a[0] - b[0])) {
      if (spans.some(([from, to]) => start >= from && start < to) || text[end + 1] === "(") continue
      const suffixEnd = text[end + 1] === "[" ? ends.get(end + 1) : undefined
      const suffix = suffixEnd === undefined ? "" : text.slice(end + 2, suffixEnd)
      const label = suffixEnd !== undefined && suffix.trim() ? suffix : text.slice(start + 1, end)
      if (!defs.has(referenceKey(label))) continue
      spans.push([start, suffixEnd === undefined ? end + 1 : suffixEnd + 1])
    }
    spans.sort((a, b) => a[0] - b[0])
    let blank = ""
    let at = 0
    for (const [from, to] of spans) {
      if (from < at) continue
      blank += text.slice(at, from) + text.slice(from, to).replace(/[^\n]/g, "")
      at = to
    }
    out.push(...(blank + text.slice(at)).split("\n"))
    i = j + 1
  }
  return out
}

function checkUnlinked(repo: Repo, path: string, lines: string[], pattern: string): Violation[] {
  if (inPlanDir(path)) return []
  const out: Violation[] = []
  // pattern 은 idPattern 이 ADR 종류에 따라 고른 고정 식이다. 문서 글자가 식에 들어가지 않는다.
  const heading = new RegExp(String.raw`^ {0,3}#{1,6}\s+(?:${pattern})\s*:`) // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const find = new RegExp(pattern, "g") // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const docDir = posix.dirname(path)
  // 닫힌 파일 맨 위 YAML 만 제외한다. 본문 구분선과 닫히지 않은 머리말은 숨기지 않는다.
  const raw = read(repo, path)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
  const frontmatterEnd = raw[0]?.trim() === "---" ? raw.findIndex((line, i) => i > 0 && line.trim() === "---") : -1
  // 정의가 있는 참조만 링크다. 라벨이 비면 앞 글이 라벨이다.
  const defs = new Set(
    lines
      .map((line) => REFERENCE_DEF.exec(line)?.[1])
      .filter((label): label is string => !!label)
      .map(referenceKey),
  )
  const linked = blankDefinedRefs(blankOuterLinks(lines), defs)
  linked.forEach((line, i) => {
    if (i <= frontmatterEnd || heading.test(lines[i] ?? "")) return
    const outside = line.replace(REFERENCE_DEF, "")
    for (const m of outside.matchAll(find)) {
      const id = normalizeId(m[0])
      const candidates = repo.adrs
        .filter((a) => matchesId(a, id))
        .map((a) => a.path)
        .sort((a, b) => commonDepth(docDir, posix.dirname(b)) - commonDepth(docDir, posix.dirname(a)) || (a < b ? -1 : 1))
      // 후보가 자기 하나뿐인 경우만 제외한다. 폴더별로 같은 번호를 쓰면 링크가 필요하다.
      if (candidates.length === 1 && candidates[0] === path) continue
      const hint = candidates.length ? `→ 후보: ${candidates.join(", ")}` : "→ 후보 없음"
      out.push({ path, line: i + 1, code: "ADR_UNLINKED", message: `${id} ${hint}` })
    }
  })
  return out
}

function metasOf(repo: Repo) {
  const byPath = new Map(repo.adrs.map((a) => [a.path, a]))
  const metas = new Map<string, AdrMeta>()
  for (const adr of repo.adrs) metas.set(adr.path, metaOf(repo, adr, byPath))
  return metas
}

function checkAdrDirs(repo: Repo, opts: Options, metas: Map<string, AdrMeta>): Violation[] {
  const out: Violation[] = []
  for (const dir of repo.adrDirs) {
    const files = repo.adrs.filter((a) => a.dir === dir).sort(byName)
    const index = `${dir}/INDEX.md`
    const indexAbs = join(repo.root, index)

    if (opts.index === "generated") {
      const want = indexFor(repo, dir, metas, opts)
      const have = isFile(indexAbs) ? readFileSync(indexAbs, "utf8") : null
      if (have !== want)
        out.push({ path: index, line: 1, code: "INDEX_STALE", message: have === null ? "INDEX.md 가 없다. write-index 를 돌린다" : "write-index 결과와 다르다. write-index 를 돌린다", adrDir: dir })
    } else if (isFile(indexAbs)) {
      const listed = new Set<string>()
      for (const link of linksOf(prose(readFileSync(indexAbs, "utf8")))) {
        const local = splitLocal(link.target)
        if (!local || !local[0]) continue
        const target = rel(repo.root, resolve(repo.root, dir, local[0]))
        if (!target.startsWith(`${dir}/`)) continue
        const parsed = parseAdrName(posix.basename(target))
        if (parsed) listed.add(parsed.id)
      }
      const ids = new Set(files.map((f) => f.id))
      for (const id of [...ids].filter((x) => !listed.has(x)).sort()) out.push({ path: index, line: 1, code: "INDEX_DESYNC", message: `색인에 없다: ${id}`, adrDir: dir })
      for (const id of [...listed].filter((x) => !ids.has(x)).sort()) out.push({ path: index, line: 1, code: "INDEX_DESYNC", message: `파일이 없는 등재: ${id}`, adrDir: dir })
    }

    const seen = new Map<string, AdrFile>()
    for (const adr of files) {
      const first = seen.get(adr.id)
      if (first) out.push({ path: adr.path, line: 1, code: "ADR_DUPLICATE", message: `${adr.id} 가 ${first.path} 와 겹친다`, adrDir: dir })
      else seen.set(adr.id, adr)
    }

    if (opts.delete) {
      const archiveDir = `${dir}/${DEFAULT_ARCHIVE_DIR_NAME}`
      const insideArchive = `${archiveDir}/`
      if (isDir(join(repo.root, archiveDir))) {
        // adrDir 이 있어야 폴더 안 파일만 바뀐 PR 도 이 위반을 이번 변경으로 센다. git 변경 목록에는 폴더 경로가 없다
        out.push({ path: archiveDir, line: 1, code: "ADR_PLACEMENT", message: `지우는 저장소에는 보관 폴더 ${DEFAULT_ARCHIVE_DIR_NAME}/ 를 두지 않는다`, adrDir: archiveDir })
      }
      for (const adr of files) {
        const meta = metas.get(adr.path)!
        if (adr.path.startsWith(insideArchive)) {
          out.push({ path: adr.path, line: meta.statusLine, code: "ADR_PLACEMENT", message: "지우는 저장소의 보관 폴더에 ADR 을 두지 않는다" })
          continue
        }
        if (!isArchiveStatus(meta.status)) continue
        out.push({ path: adr.path, line: meta.statusLine, code: "ADR_PLACEMENT", message: `지우는 저장소에는 status 가 ${meta.status} 인 ADR 을 두지 않는다` })
      }
      continue
    }
    if (opts.flat) continue
    const prefix = archivePrefix(dir, opts)
    for (const adr of files) {
      const meta = metas.get(adr.path)!
      const archived = adr.path.startsWith(prefix)
      if (isArchiveStatus(meta.status) && !archived) out.push({ path: adr.path, line: meta.statusLine, code: "ADR_PLACEMENT", message: `보관 상태인 ADR 은 ${prefix} 로 옮긴다` })
      else if (archived && !isArchiveStatus(meta.status))
        out.push({
          path: adr.path,
          line: meta.statusLine,
          code: "ADR_PLACEMENT",
          message: `${opts.archiveDirName ?? DEFAULT_ARCHIVE_DIR_NAME}/ 아래 ADR 의 status 는 superseded 또는 retired 여야 한다 (현재: ${meta.status})`,
        })
    }
  }
  return out
}

// ---------- 관심사 하나와 대체 참조 ----------

// 「~고,」 는 절 둘을 잇는다. 쉼표 없는 「두고 가리킨다」 는 대개 한 결정의 방법이라 보지 않는다.
// 「고」 로 끝나는 명사는 뺀다.
const JOINED_NOUNS = new Set(["참고", "경고", "광고", "창고", "재고", "최고", "원고", "신고", "사고", "보고", "선고"])

export function joinedTitle(title: string): string | null {
  const visible = title.replace(/(`+)[\s\S]*?\1/g, " ")
  for (const m of visible.matchAll(/([가-힣]+고),/g)) if (!JOINED_NOUNS.has(m[1])) return `${m[1]},`
  return null
}

// 경고는 종료 코드에 세지 않는다. related 는 --changed-since 에서 함께 바뀌었는지 볼 경로다.
export type AdrWarning = { path: string; line: number; code: string; message: string; related: string[] }

function linkedPaths(repo: Repo, path: string): { line: number; path: string }[] {
  const out: { line: number; path: string }[] = []
  for (const link of linksOf(prose(read(repo, path)))) {
    const local = splitLocal(link.target)
    if (!local || !local[0]) continue
    out.push({ line: link.line, path: rel(repo.root, resolve(repo.root, posix.dirname(path), local[0])) })
  }
  return out
}

function checkSupersession(repo: Repo, metas: Map<string, AdrMeta>, opts: Options): { violations: Violation[]; warnings: AdrWarning[] } {
  const violations: Violation[] = []
  const warnings: AdrWarning[] = []
  const byPath = new Map(repo.adrs.map((a) => [a.path, a]))
  const archived = (adr: AdrFile) => isArchiveStatus(metas.get(adr.path)!.status) || placedInArchive(adr.path, adr.dir, opts)

  for (const adr of repo.adrs) {
    const meta = metas.get(adr.path)!
    const joined = archived(adr) ? null : joinedTitle(meta.title)
    if (joined)
      warnings.push({ path: adr.path, line: meta.titleLine, code: "ADR_TITLE_JOINED", message: `제목이 「${joined}」 로 결정 둘을 이었을 수 있다. 관심사가 둘이면 ADR 을 나눈다`, related: [] })
    if (!archived(adr) && meta.replacedBy.length > 1)
      warnings.push({
        path: adr.path,
        line: meta.statusLine,
        code: "ADR_PARTIAL_STACK",
        message: `부분 대체가 ${meta.replacedBy.map((r) => r.adr.id).join(", ")} 로 겹친다. 지금 결정을 한 ADR 에서 읽을 수 없으면 새 ADR 로 다시 쓰고 이 ADR 을 전체 대체로 표시한다`,
        related: meta.replacedBy.map((r) => r.adr.path),
      })
    // 대체한 쪽도 원본을 링크해 양방향으로 찾게 한다
    for (const { adr: by } of meta.replacedBy) {
      if (by.path === adr.path) continue
      if (linkedPaths(repo, by.path).some((l) => l.path === adr.path)) continue
      violations.push({ path: by.path, line: 1, code: "ADR_BACKLINK", message: `${adr.id} (${adr.path}) 를 대체했는데 링크가 없다. 대체한 원본을 링크한다`, target: adr.path })
    }
  }

  const indexes = new Set(repo.adrDirs.map((d) => `${d}/INDEX.md`))
  for (const path of repo.markdown) {
    if (indexes.has(path) || inPlanDir(path) || posix.basename(path) === "CHANGELOG.md") continue
    const self = byPath.get(path)
    if (self && archived(self)) continue
    for (const link of linkedPaths(repo, path)) {
      const target = byPath.get(link.path)
      if (!target || target.path === path || !archived(target)) continue
      const meta = metas.get(target.path)!
      if (self && meta.replacedBy.some((r) => r.adr.path === path)) continue
      const now = meta.replacedBy.map((r) => r.adr.id).join(", ")
      warnings.push({
        path,
        line: link.line,
        code: "ADR_SUPERSEDED_REF",
        message: `${target.path} 는 대체된 ${target.id} 다. 지금 결정${now ? `(${now})` : ""}을 가리키게 고치거나, 이력으로 읽히게 쓴다`,
        related: [target.path],
      })
    }
  }
  return { violations, warnings }
}

// added 는 기준에 없던 경로다. 이름만 바꾼 파일은 넣지 않는다.
// 새 ADR 은 기술 결정만 담는다. 이미 있던 domain-policy ADR 은 결정 기록이라 보지 않는다.
function checkPolicyType(repo: Repo, metas: Map<string, AdrMeta>, opts: Options, changes: Changes | null): AdrWarning[] {
  if (!changes?.added) return []
  const out: AdrWarning[] = []
  for (const adr of repo.adrs) {
    if (!changes.added.has(adr.path)) continue
    const meta = metas.get(adr.path)!
    if (meta.decisionType !== "domain-policy" || isArchiveStatus(meta.status)) continue
    if (placedInArchive(adr.path, adr.dir, opts)) continue
    out.push({
      path: adr.path,
      line: meta.decisionTypeLine,
      code: "ADR_POLICY_TYPE",
      message: "새 ADR 의 decision-type 이 domain-policy 다. 정책 결정은 spec 결정 표와 도메인 문서에 두고, 새 ADR 은 architecture 나 engineering-process 만 쓴다",
      related: [],
    })
  }
  return out
}

// 파일 이름에서 번호나 날짜를 뺀 슬러그다. `012-connector-retry.md` 는 `connector-retry` 다
function adrSlug(path: string): string | null {
  const base = posix.basename(path)
  const date = /^ADR-\d{8}-(.+)\.md$/.exec(base)
  if (date) return date[1]
  const area = /^ADR-[A-Za-z]*\d+-(.+)\.md$/.exec(base)
  if (area) return area[1]
  const number = /^\d{3,}-(.+)\.md$/.exec(base)
  if (number) return number[1]
  return null
}

function currentAdr(meta: AdrMeta, adr: AdrFile, opts: Options) {
  return !isArchiveStatus(meta.status) && !placedInArchive(adr.path, adr.dir, opts)
}

// 이름 규칙은 가장 긴 앞부분 하나만 쓴다. 영역은 쉼표로 나눈 값과 같아야 한다
function checkFolderTopics(repo: Repo, metas: Map<string, AdrMeta>, opts: Options): Violation[] {
  const topics = opts.folderTopics
  if (topics.length === 0) return []
  const out: Violation[] = []
  for (const adr of repo.adrs) {
    const meta = metas.get(adr.path)!
    const hits: { label: string; dir: string }[] = []
    const slug = adrSlug(adr.path)
    const names = topics.filter((topic) => topic.kind === "name" && slug !== null && slug.startsWith(topic.key))
    const name = names.reduce<FolderTopic | null>((best, topic) => (!best || topic.key.length > best.key.length ? topic : best), null)
    if (name) hits.push({ label: `이름 ${name.key}`, dir: name.dir })
    const tokens = [
      ...new Set(
        (meta.area ?? "")
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean),
      ),
    ]
    for (const token of tokens) {
      const area = topics.find((topic) => topic.kind === "area" && topic.key === token)
      if (area) hits.push({ label: `영역 ${token}`, dir: area.dir })
    }
    const dirs = [...new Set(hits.map((hit) => hit.dir))]
    if (dirs.length === 0 || (dirs.length === 1 && dirs[0] === adr.dir)) continue
    const labels = hits.map((hit) => hit.label)
    const listed = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")} 와 ${labels[labels.length - 1]}`
    const message = dirs.length === 1 ? `${listed} 에 해당하는 ADR 은 ${dirs[0]} 에 둔다` : `${hits.map((hit) => `${hit.label} 는 ${hit.dir}`).join(", ")} 를 가리킨다`
    const line = hits.some((hit) => hit.label.startsWith("영역 ")) ? meta.areaLine : 1
    out.push({ path: adr.path, line, code: "ADR_FOLDER", message })
  }
  return out
}

// 개정 이력 줄. 날짜는 앞이나 뒤에 붙을 수 있다. `개정 방식` 처럼 다른 말이 이어지면 이력이 아니다
const REVISION_LABEL = String.raw`(?:개정(?:\s*이력)?(?:\s*\(?\s*\d{4}-\d{2}-\d{2}[^*]*)?|\d{4}-\d{2}-\d{2}\s*개정)\s*:?\s*`
const REVISION_LINE = new RegExp(String.raw`^\s*(?:[-*+]\s+\*\*${REVISION_LABEL}\*\*|#{1,6}\s+${REVISION_LABEL}$)`)

export function isRevisionLine(line: string): boolean {
  return REVISION_LINE.test(line)
}

function checkRevisions(repo: Repo, metas: Map<string, AdrMeta>, opts: Options): Violation[] {
  if (!opts.reviseInPlace) return []
  const out: Violation[] = []
  for (const adr of repo.adrs) {
    // 보관한 ADR 은 이력으로만 읽으므로 고치게 하지 않는다
    if (!currentAdr(metas.get(adr.path)!, adr, opts)) continue
    prose(read(repo, adr.path), false).forEach((line, i) => {
      if (!isRevisionLine(line)) return
      const text = line.trim()
      const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text
      out.push({ path: adr.path, line: i + 1, code: "ADR_REVISION", message: `개정 이력 줄이 있다. 본문을 지금 결정으로 고치고 이 줄을 지운다: ${shown}` })
    })
  }
  return out
}

// 남길 조건 표의 왼쪽 칸에 적힌 문구만 본다. 비슷한 말은 맞추지 않는다
const NOT_ADR_RULES: { phrase: RegExp; message: string }[] = [
  {
    phrase: /동작 규칙|상태를 저장하는 단위/,
    message: "코드의 동작 규칙이나 상태를 저장하는 단위는 ADR 이 아니다. 그 기능 문서의 결정 표나 코드 머리 주석에 둔다",
  },
  {
    phrase: /(?:파일|폴더) 하나(?:의|을|를)? (?:자리|이름|등록)/,
    message: "파일이나 폴더 하나의 자리, 이름, 등록 여부는 ADR 이 아니다. 구조 문서나 기여 안내의 한 줄, PR 본문에 둔다",
  },
  {
    phrase: /(?:제품|화면|운영) 정책/,
    message: "제품, 화면, 운영 정책은 ADR 이 아니다. spec 결정 표에 두고, 여러 기능에 걸리면 도메인 문서에 둔다",
  },
  {
    phrase: /단순한 개발 절차 규칙/,
    message: "단순한 개발 절차 규칙은 ADR 이 아니다. 그 절차 문서에 둔다",
  },
  {
    phrase: /문서를 쓰는 규칙|ADR 에 무엇을 남길지/,
    message: "문서를 쓰는 규칙은 ADR 이 아니다. 그 규칙을 가진 문서에 둔다",
  },
]

function checkNewAdrNotes(repo: Repo, metas: Map<string, AdrMeta>, opts: Options, changes: Changes | null): AdrWarning[] {
  if (!changes?.added) return []
  const out: AdrWarning[] = []
  for (const adr of repo.adrs) {
    if (!changes.added.has(adr.path)) continue
    const meta = metas.get(adr.path)!
    if (!currentAdr(meta, adr, opts)) continue
    if (!meta.decisionType) {
      out.push({
        path: adr.path,
        line: 1,
        code: "ADR_TYPE_MISSING",
        message: "새 ADR 에 decision-type 이 없다. architecture 나 engineering-process 를 적는다",
        related: [],
      })
    }
    const fields = [{ line: meta.titleLine, text: meta.title }]
    if (meta.decision) fields.push({ line: meta.decisionLine, text: meta.decision })
    for (const rule of NOT_ADR_RULES) {
      const hit = fields.find((field) => rule.phrase.test(field.text))
      if (!hit) continue
      out.push({ path: adr.path, line: hit.line, code: "ADR_NOT_RECORD", message: rule.message, related: [] })
    }
  }
  return out
}

// renamed 는 새 경로에서 옛 경로로 가는 짝이다
export type Changes = { changed: Set<string>; gone: Set<string>; added?: Set<string>; renamed?: Map<string, string> }

// git diff --name-status -z 와 status --porcelain -z 를 읽는다.
export function parseNameStatus(text: string, changes: Changes) {
  const parts = text.split("\0")
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i]
    if (!status) continue
    if (/^[RC]/.test(status)) {
      const from = parts[++i]
      const to = parts[++i]
      if (status[0] === "R" && from) changes.gone.add(from)
      if (to) changes.changed.add(to)
      // --no-renames 로 먼저 읽어 A 로 넣었으면 뺀다
      if (to && status[0] === "R") changes.added?.delete(to)
      if (from && to && status[0] === "R") changes.renamed?.set(to, from)
    } else {
      const path = parts[++i]
      if (!path) continue
      if (status[0] === "D") changes.gone.add(path)
      else changes.changed.add(path)
      if (status[0] === "A") changes.added?.add(path)
    }
  }
}

export function parsePorcelain(text: string, changes: Changes) {
  const parts = text.split("\0")
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const path = entry.slice(3)
    if (xy.includes("R") || xy.includes("C")) {
      const from = parts[++i]
      if (xy.includes("R") && from) changes.gone.add(from)
      changes.changed.add(path)
      // 커밋한 새 파일을 작업 트리에서 옮기면 새 경로가 새 파일 표시를 이어받는다
      if (from && changes.added?.delete(from)) changes.added.add(path)
      if (from && xy.includes("R")) changes.renamed?.set(path, changes.renamed.get(from) ?? from)
    } else if (xy.includes("D")) changes.gone.add(path)
    else {
      changes.changed.add(path)
      // ` A` 는 intent-to-add(`git add -N`)다. 색인에는 빈 파일로 있고 작업 트리에는 새 파일이다.
      if (xy === "??" || xy === " A" || xy[0] === "A") changes.added?.add(path)
    }
  }
}

function changesSince(root: string, ref: string): Changes {
  const changes: Changes = { changed: new Set(), gone: new Set(), added: new Set(), renamed: new Map() }
  const diff = git(root, ["diff", "--name-status", "-z", "--no-renames", `${ref}...HEAD`])
  if (diff === null) throw new UsageError(`기준 ref 를 읽지 못했다: ${ref}`)
  parseNameStatus(diff, changes)
  const renamed = git(root, ["diff", "--name-status", "-z", "-M", `${ref}...HEAD`])
  if (renamed !== null) parseNameStatus(renamed, changes)
  const status = git(root, ["status", "--porcelain", "-z", "--untracked-files=all"])
  if (status === null) throw new Error("git status 를 읽지 못했다")
  parsePorcelain(status, changes)
  return changes
}

export function isChanged(v: Violation, changes: Changes) {
  if (changes.changed.has(v.path)) return true
  // 기능 폴더 위반의 경로는 폴더일 수 있다. 그 아래 파일이 바뀌면 이번 변경이다
  if (v.code.startsWith("FEATURE_")) {
    for (const path of changes.changed) if (path.startsWith(`${v.path}/`)) return true
    return false
  }
  if (v.adrDir) {
    const prefix = `${v.adrDir}/`
    for (const p of [...changes.changed, ...changes.gone]) if (p.startsWith(prefix)) return true
  }
  if (v.target && v.code === "ADR_BACKLINK" && changes.changed.has(v.target)) return true
  if (v.target && (v.code === "BROKEN_LINK" || v.code === "BROKEN_ANCHOR")) {
    if (changes.gone.has(v.target) || changes.changed.has(v.target)) return true
    // 폴더째 옮겼으면 대상 아래 경로가 지워진 목록에 있다
    // 지운 심볼릭 링크나 서브모듈 안을 가리켰으면 대상의 상위 경로가 있다
    for (const p of changes.gone) if (p.startsWith(`${v.target}/`) || v.target.startsWith(`${p}/`)) return true
  }
  // README 자체는 그대로여도, 이번 변경에 든 문서를 README 가 링크하지 않으면 이번 변경이다.
  if (v.code === "README_MISSING" && v.target && (changes.changed.has(v.target) || changes.gone.has(v.target))) return true
  return false
}

// 파일 안 한 줄에 묶인 위반이다. 파일을 고쳤다고 원래 있던 이 위반까지 PR 몫으로 세지 않는다.
const BASELINE_CODES = new Set(["BROKEN_LINK", "BROKEN_ANCHOR", "ADR_UNLINKED", "ADR_REVISION"])

// ADR_UNLINKED 의 메시지 뒤쪽 후보 경로는 ADR 이름이 바뀌면 달라지므로 식별자만 비교한다.
// 날짜형 식별자(`ADR-20261007 / alpha`)는 공백을 품으므로 `→` 앞까지 자른다.
export function baselineKey(v: Violation) {
  const target = v.code === "ADR_UNLINKED" ? v.message.split(" → ")[0] : v.message
  return `${v.path}\0${v.code}\0${target}`
}

// 기준 쪽 위반 수만큼 같은 열쇠의 위반을 원래 있던 것으로 본다. 같은 깨진 링크를 하나 더 적으면 남는 하나가 새 위반이다.
export function splitPreexisting(mine: Violation[], base: Violation[]) {
  const left = new Map<string, number>()
  for (const v of base) if (BASELINE_CODES.has(v.code)) left.set(baselineKey(v), (left.get(baselineKey(v)) ?? 0) + 1)
  const fresh: Violation[] = []
  const preexisting: Violation[] = []
  for (const v of mine) {
    const n = BASELINE_CODES.has(v.code) ? (left.get(baselineKey(v)) ?? 0) : 0
    if (n > 0) {
      left.set(baselineKey(v), n - 1)
      preexisting.push(v)
    } else fresh.push(v)
  }
  return { fresh, preexisting }
}

// git ls-tree -r -z 출력에서 서브모듈(gitlink, 모드 160000) 경로를 고른다.
export function submodulePaths(text: string): string[] {
  return text
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1))
}

function insideAny(path: string, dirs: string[]) {
  return dirs.some((d) => path === d || path.startsWith(`${d}/`))
}

// merge-base 를 임시 워크트리로 꺼내 같은 검사를 돌린다. 범위는 비교 대상이 아니라 끈다.
// docs-audit 구조 위반은 기준에 없었으면 이번 변경으로 가리려고 그대로 둔다.
function baselineViolations(root: string, ref: string, opts: Options): Violation[] {
  const base = git(root, ["merge-base", ref, "HEAD"])
  if (base === null) throw new UsageError(`기준 ref 와 HEAD 의 merge-base 를 찾지 못했다: ${ref}`)
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "adr-docs-base-"))), "tree")
  // 저장소 훅이 임시 워크트리에서 돌지 않게 끈다
  const added = git(root, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "-q", dir, base.trim()])
  if (added === null) throw new Error(`기준 쪽 워크트리를 만들지 못했다: ${base.trim()}`)
  try {
    const found = collectViolations(dir, { ...opts, changedSince: undefined, scope: undefined, ignoreBadFeatureConfig: true }).violations
    // 임시 워크트리는 서브모듈을 초기화하지 않아 그 안을 가리키는 링크가 기준 쪽에서도 깨진다. 원래 있던 위반으로 보지 않는다
    const listed = git(root, ["ls-tree", "-r", "-z", base.trim()])
    if (listed === null) throw new UsageError("기준 커밋의 서브모듈 목록을 읽지 못했다")
    const subs = submodulePaths(listed)
    return found.filter((v) => !(v.target && (v.code === "BROKEN_LINK" || v.code === "BROKEN_ANCHOR") && insideAny(v.target, subs)))
  } finally {
    // prune 은 옮겼거나 잠시 뗀 다른 워크트리의 기록까지 지우므로 부르지 않는다
    git(root, ["worktree", "remove", "--force", dir])
    rmSync(resolve(dir, ".."), { recursive: true, force: true })
  }
}

function format(v: Violation) {
  return `${v.path}:${v.line}: ${v.code} ${v.message}`
}

function scopeOf(root: string, opts: Options) {
  if (opts.scope === undefined) return undefined
  const relPath = rel(root, resolve(process.cwd(), opts.scope))
  // 저장소 루트는 상대 경로가 빈 글이다. 그건 전체 범위다. `..` 로 나가면 저장소 밖이다.
  if (relPath === ".." || relPath.startsWith("../")) throw new UsageError(`범위는 저장소 안의 경로다: ${opts.scope}`)
  return relPath || "."
}

function inScope(path: string, scope: string | undefined) {
  return !scope || scope === "." || path === scope || path.startsWith(`${scope}/`)
}

const DOCS_AUDIT_OVERLAY = "docs-audit-overlay.md"
const EXCLUDED_DOC_DIRS = [".git", ".claude", ".codex", ".agents", "node_modules"]
const DOC_ENTRYPOINTS = new Set(["README.md", "INDEX.md", "CLAUDE.md", "AGENTS.md"])

function checkDocumentStructure(repo: Repo, scope: string | undefined): Violation[] {
  const [sub] = targets(repo.root, scope ? [scope] : [])
  const overlays = searchOrder(repo.root, "docs-audit", sub)
    .filter((path) => !path.startsWith("(없음)") && posix.basename(path) === DOCS_AUDIT_OVERLAY)
    .map((path) => read(repo, path))
  const setting = (name: string) => {
    for (const overlay of overlays) {
      const value = overlayCell(overlay, name)
      if (value) return codes(value)
    }
    return []
  }
  const orphans = setting("고아 문서 검사")[0] === "켜기"
  const readmes = setting("README 누락 검사")[0] === "켜기"
  if (!orphans && !readmes) return []

  const excluded = new Set([...EXCLUDED_DOC_DIRS, ...setting("문서 검사 제외 폴더")])
  const files = new Set(
    repo.markdown.filter(
      (path) =>
        !path
          .split("/")
          .slice(0, -1)
          .some((part) => excluded.has(part)),
    ),
  )
  const incoming = new Set<string>()
  const readmeTargets = new Map<string, Set<string>>()
  // 발견 범위가 좁아도 들어오는 링크는 저장소 전체에서 찾는다.
  for (const source of files) {
    const readme = readmes && posix.basename(source) === "README.md" ? new Set<string>() : undefined
    if (readme) readmeTargets.set(source, readme)
    if (!orphans && !readme) continue
    for (const target of documentLinkTargets(prose(read(repo, source)))) {
      const rootRelative = target.startsWith("/") && !target.startsWith("//")
      const local = splitLocal(rootRelative ? target.slice(1) : target)
      if (!local?.[0]) continue
      const path = posix.join(rootRelative ? "." : posix.dirname(source), local[0])
      if (path === source || !files.has(path)) continue
      if (orphans) incoming.add(path)
      readme?.add(path)
    }
  }

  const violations: Violation[] = []
  for (const path of files) {
    const name = posix.basename(path)
    const scoped = inScope(path, scope)
    if (orphans && scoped && !DOC_ENTRYPOINTS.has(name) && !incoming.has(path)) {
      violations.push({ path, line: 1, code: "ORPHAN_DOC", message: "다른 문서에서 이 문서로 오는 링크가 없다" })
    }
    const readme = posix.join(posix.dirname(path), "README.md")
    const linked = readmeTargets.get(readme)
    if (name !== "README.md" && linked && (scoped || inScope(readme, scope)) && !linked.has(path)) {
      violations.push({ path: readme, line: 1, code: "README_MISSING", message: name, target: path })
    }
  }
  return violations
}

export type CheckResult = { lines: string[]; failed: boolean; checked: number; adrDirs: number; notice: string[]; warnings: string[] }

// 이 PR 이 고친 문서의 양식을 갈라진 커밋의 같은 문서와 비교한다. 판정은 doc-forms.ts 가 갖는다
function checkChangedForms(root: string, ref: string, opts: Options, changes: Changes): FormResult {
  const repo = loadRepo(root, opts.adrDirs)
  const scope = scopeOf(root, opts)
  const changed = repo.markdown.filter((path) => changes.changed.has(path) && inScope(path, scope) && isPlainFile(join(root, path)))
  if (changed.length === 0) return { violations: [], outside: [], warnings: [] }
  const merged = git(root, ["merge-base", ref, "HEAD"])
  if (merged === null) throw new UsageError(`기준 ref 와 HEAD 의 merge-base 를 찾지 못했다: ${ref}`)
  const commit = merged.trim()
  const textAt = (path: string) => {
    if (git(root, ["cat-file", "-e", `${commit}:${path}`]) === null) return null
    const text = git(root, ["show", `${commit}:${path}`])
    if (text === null) throw new Error(`기준 커밋의 문서를 읽지 못했다: ${path}`)
    return text
  }
  const base = (path: string) => {
    // 이름 변경으로 잡히지 않은 이동은 지운 파일 가운데 이름이 같은 하나와 짝짓는다. GLOSSARY.md 는 docs/glossary.md 로 옮긴다
    const sameName = [...changes.gone].filter((gone) => posix.basename(gone).toLowerCase() === posix.basename(path).toLowerCase() && kindByPath(gone) === kindByPath(path))
    for (const from of [changes.renamed?.get(path) ?? path, ...(sameName.length === 1 ? sameName : [])]) {
      const text = textAt(from)
      if (text !== null) return { path: from, text }
    }
    return null
  }
  const metas = metasOf(repo)
  const archived = (adr: AdrFile) => isArchiveStatus(metas.get(adr.path)!.status) || placedInArchive(adr.path, adr.dir, opts)
  const newAdrs = repo.adrs.filter((adr) => changed.includes(adr.path) && !archived(adr) && base(adr.path) === null).map((adr) => adr.path)
  const adrs = new Set(repo.adrs.map((adr) => adr.path))
  return checkForms({ changed: changed.filter((path) => !adrs.has(path)), newAdrs, read: (path) => read(repo, path), base, isDir: (path) => isDir(join(root, path)) })
}

type Collected = { violations: Violation[]; warnings: string[]; notice: string[]; checked: number; adrDirs: number }

// texts 는 디스크 대신 읽을 문서의 글이다
function collectViolations(root: string, opts: Options, changes: Changes | null = null, texts: Map<string, string> = new Map()): Collected {
  const repo = loadRepo(root, opts.adrDirs)
  for (const [path, text] of texts) repo.text.set(path, text)
  const notice: string[] = []
  if (repo.adrDirs.length === 0) notice.push(`ADR 폴더를 찾지 못해 ADR 검사를 건너뛴다: ${opts.adrDirs.join(", ")}`)
  const scope = scopeOf(root, opts)
  if (scope !== undefined && !existsSync(join(root, scope))) throw new UsageError(`범위를 찾을 수 없다: ${opts.scope}`)

  const kinds = new Set(repo.adrs.map((a) => a.kind))
  const pattern = idPattern(kinds, idShapes(repo.adrs))
  const anchors = new Map<string, Set<string>>()
  const ambiguous = new Map<string, Set<string>>()
  const warnings: string[] = []
  const violations: Violation[] = []
  let checked = 0
  // 생성 색인은 INDEX_STALE 이 보증한다. ADR 제목에 다른 식별자나 링크가 있으면 색인 칸이
  // ADR_UNLINKED·BROKEN_LINK 로 걸리는데, 색인은 직접 고치지 않으므로 풀 길이 없다.
  const generated = new Set(opts.index === "generated" ? repo.adrDirs.map((d) => `${d}/INDEX.md`) : [])
  for (const path of repo.markdown) {
    if (!inScope(path, scope)) continue
    checked++
    if (generated.has(path)) continue
    const lines = prose(read(repo, path))
    if (repo.notUtf8.has(path) && (!changes || changes.changed.has(path))) warnings.push(`${path}:1: NOT_UTF8 UTF-8 이 아니어서 제대로 읽지 못했다. UTF-8 로 바꾼 뒤 다시 검사한다`)
    violations.push(...checkLinks(repo, path, lines, anchors, warnings, ambiguous))
    if (pattern) violations.push(...checkUnlinked(repo, path, lines, pattern))
  }
  const metas = metasOf(repo)
  violations.push(...checkAdrDirs(repo, opts, metas).filter((v) => inScope(v.path, scope)))
  violations.push(...checkFolderTopics(repo, metas, opts).filter((v) => inScope(v.path, scope)))
  violations.push(...checkRevisions(repo, metas, opts).filter((v) => inScope(v.path, scope)))
  const supersession = checkSupersession(repo, metas, opts)
  violations.push(...supersession.violations.filter((v) => inScope(v.path, scope)))
  for (const w of [...supersession.warnings, ...checkPolicyType(repo, metas, opts, changes), ...checkNewAdrNotes(repo, metas, opts, changes)]) {
    if (!inScope(w.path, scope)) continue
    if (changes && ![w.path, ...w.related].some((p) => changes.changed.has(p))) continue
    warnings.push(`${w.path}:${w.line}: ${w.code} ${w.message}`)
  }
  if (opts.docsAudit) violations.push(...checkDocumentStructure(repo, scope))
  try {
    violations.push(...checkFeatureAreas(root).filter((v) => inScope(v.path, scope)))
  } catch (error) {
    if (!(error instanceof FeatureConfigError) || !opts.ignoreBadFeatureConfig) throw error
  }
  violations.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))
  return { violations, warnings, notice, checked, adrDirs: repo.adrDirs.length }
}

export function runCheck(root: string, opts: Options): CheckResult {
  const changes = opts.changedSince ? changesSince(root, opts.changedSince) : null
  const { violations, warnings, notice, checked, adrDirs } = collectViolations(root, opts, changes)
  if (!changes || !opts.changedSince) return { lines: violations.map(format), failed: violations.length > 0, checked, adrDirs, notice, warnings }
  let mine = violations.filter((v) => isChanged(v, changes))
  // 기준 쪽 검사는 비교할 위반이 있을 때만 돌린다. 저장소 전체를 한 번 더 꺼내야 해서 느리다.
  // 기능 폴더 위반은 파일을 고치지 않아도 목록이나 배치를 바꿔 새로 생길 수 있다. 기준에 없으면 이번 변경이다.
  // 고아 문서와 README 누락도 그 파일은 그대로인데 링크만 빠져 새로 생긴다. 기준에 없으면 이번 변경이다.
  const featureOutside = violations.filter((v) => v.code.startsWith("FEATURE_") && !mine.includes(v))
  const structureOutside = violations.filter((v) => (v.code === "ORPHAN_DOC" || v.code === "README_MISSING") && !mine.includes(v))
  if (mine.some((v) => BASELINE_CODES.has(v.code)) || featureOutside.length > 0 || structureOutside.length > 0) {
    const base = baselineViolations(root, opts.changedSince, opts)
    if (mine.some((v) => BASELINE_CODES.has(v.code))) mine = splitPreexisting(mine, base).fresh
    const seenFeature = new Set(base.filter((v) => v.code.startsWith("FEATURE_")).map(baselineKey))
    for (const v of featureOutside) if (!seenFeature.has(baselineKey(v))) mine.push(v)
    const seenStructure = new Set(base.filter((v) => v.code === "ORPHAN_DOC" || v.code === "README_MISSING").map(baselineKey))
    for (const v of structureOutside) if (!seenStructure.has(baselineKey(v))) mine.push(v)
  }
  const others = violations.filter((v) => !mine.includes(v))
  const forms = checkChangedForms(root, opts.changedSince, opts, changes)
  mine.push(...forms.violations)
  others.push(...forms.outside)
  warnings.push(...forms.warnings)
  const byPlace = (a: Violation, b: Violation) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)
  mine.sort(byPlace)
  others.sort(byPlace)
  const lines = mine.map(format)
  if (others.length) lines.push("PR 밖 위반:", ...others.map(format))
  return { lines, failed: mine.length > 0, checked, adrDirs, notice, warnings }
}

// 「ADR 문서 검사」 의 $BASE 를 줄 사람이 없는 훅이 쓰는 기준이다. 원격의 기본 브랜치를 모르면 흔한 이름을 차례로 본다
function defaultBase(root: string): string | null {
  const head = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim()
  return [head, "origin/main", "origin/master", "main", "master"].find((ref) => ref && git(root, ["rev-parse", "--verify", "--quiet", ref]) !== null) ?? null
}

export type WrittenAdr = { isNew: boolean; lines: string[] }

// 작성 훅(hooks/adr-write.ts)이 방금 쓴 ADR 하나를 본다. path 는 저장소 루트 기준이다. 판정은 check --changed-since 와 같고 그 파일의 것만 낸다.
// 원래 있던 위반은 임시 워크트리를 만들지 않고 가린다. 기준 커밋의 글을 지금 저장소에 놓고 같은 검사를 돌려 뺀다. 편집마다 저장소를 꺼내면 느리다.
// isNew 는 기준에 없던 현행 ADR 인가다. 기준 브랜치를 찾지 못하거나 git 이 무시하는 파일이면 null 이다
export function checkWrittenAdr(root: string, path: string): WrittenAdr | null {
  const ref = defaultBase(root)
  if (ref === null) return null
  const opts: Options = { ...parseArgs(["check"], readOverlayDefaults(root)), scope: join(root, path) }
  const repo = loadRepo(root, opts.adrDirs)
  const adr = repo.adrs.find((item) => item.path === path)
  if (!adr) return null
  const changes = changesSince(root, ref)
  if (!changes.changed.has(path)) return { isNew: false, lines: [] }
  const { violations, warnings } = collectViolations(root, opts, changes)
  let mine = violations.filter((v) => v.path === path)
  if (!changes.added?.has(path) && mine.some((v) => BASELINE_CODES.has(v.code))) {
    const base = git(root, ["merge-base", ref, "HEAD"])
    const text = base === null ? null : git(root, ["show", `${base.trim()}:${changes.renamed?.get(path) ?? path}`])
    if (text !== null) mine = splitPreexisting(mine, collectViolations(root, opts, null, new Map([[path, text]])).violations).fresh
  }
  const forms = checkChangedForms(root, ref, opts, changes)
  const isNew = (changes.added?.has(path) ?? false) && currentAdr(metasOf(repo).get(path)!, adr, opts)
  return { isNew, lines: [...[...mine, ...forms.violations].map(format), ...[...warnings, ...forms.warnings].map((line) => `경고: ${line}`)] }
}

export function runWriteIndex(root: string, opts: Options): string[] {
  const repo = loadRepo(root, opts.adrDirs)
  if (repo.adrDirs.length === 0) throw new UsageError(`색인을 쓸 ADR 폴더가 없다: ${opts.adrDirs.join(", ")}`)
  const metas = metasOf(repo)
  const written: string[] = []
  for (const dir of repo.adrDirs) {
    const content = indexFor(repo, dir, metas, opts)
    const abs = join(root, dir, "INDEX.md")
    const have = isFile(abs) ? readFileSync(abs, "utf8") : null
    if (have === content) continue
    writeFileSync(abs, content)
    written.push(`${dir}/INDEX.md`)
  }
  return written
}

// ---------- supersede ----------

type Report = { path: string; line: number; code: string; message: string }
type LinkEdit = { line: number; target: string }

// 코드 스팬을 같은 길이의 공백으로 바꾼다. 줄 번호와 글자 위치를 유지한 채 스팬 안 링크를 건너뛴다.
function maskedLines(lines: string[], hidden: boolean[]): string[] {
  const masked = lines
    .map((line, index) => (hidden[index] ? "" : line))
    .join("\n")
    .replace(/(`+)((?:(?!\n[ \t]*\n)[\s\S])*?)\1(?!`)/g, (all) => all.replace(/[^\n]/g, " "))
  return masked.split("\n")
}

// HTML 주석 안을 같은 길이의 공백으로 바꾼다. 코드 블록 줄은 비운 뒤 주석을 본다. 그 안의 `-->` 는 주석을 닫지 않는다.
function maskComments(lines: string[], hidden: boolean[]): string[] {
  const view = lines.map((line, index) => (hidden[index] ? "" : line))
  const lastEnd = view.findLastIndex((line) => line.includes("-->"))
  let inComment = false
  return lines.map((line, index) => {
    if (hidden[index]) return line
    let out = ""
    let at = 0
    while (at < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", at)
        if (end < 0) {
          out += " ".repeat(line.length - at)
          break
        }
        out += " ".repeat(end - at) + line.slice(end, end + 3)
        inComment = false
        at = end + 3
        continue
      }
      const ticks = /^`+/.exec(line.slice(at))?.[0]
      if (ticks) {
        const close = [...line.slice(at + ticks.length).matchAll(/`+/g)].find(([run]) => run === ticks)
        const span = close ? line.slice(at, at + ticks.length + close.index + ticks.length) : ticks
        out += line.slice(at, at + span.length)
        at += span.length
        continue
      }
      if (line.startsWith("<!--", at) && (line.includes("-->", at + 4) || index < lastEnd)) {
        inComment = true
        out += "<!--"
        at += 4
        continue
      }
      out += line[at++]
    }
    return out
  })
}

// 코드 스팬이나 주석이면 공백이다. 링크의 `[` 가 공백이면 그 링크는 보지 않는다.
function coverComments(codeLine: string, commentLine: string): string {
  let out = ""
  for (let i = 0; i < codeLine.length; i++) out += commentLine[i] === " " ? " " : codeLine[i]
  return out
}

function visibleForLinks(lines: string[], hidden: boolean[]): string[] {
  const code = maskedLines(lines, hidden)
  const comments = maskComments(lines, hidden)
  return code.map((line, index) => coverComments(line, comments[index] ?? line))
}

// 줄마다 자기 줄바꿈을 남긴다. 맨 끝 줄에 줄바꿈이 없으면 그 끝은 빈 글이다. 맨 `CR` 은 줄바꿈이 아니다.
function splitLines(text: string): { lines: string[]; endings: string[] } {
  const lines: string[] = []
  const endings: string[] = []
  const breaks = /\r?\n/g
  let last = 0
  for (const found of text.matchAll(breaks)) {
    lines.push(text.slice(last, found.index))
    endings.push(found[0])
    last = found.index + found[0].length
  }
  lines.push(text.slice(last))
  endings.push("")
  return { lines, endings }
}

function joinLines(lines: string[], endings: string[]) {
  let out = ""
  for (let i = 0; i < lines.length; i++) out += lines[i] + (endings[i] ?? "")
  return out
}

// 넣은 줄은 이웃 줄의 줄바꿈을 쓴다. 다른 줄의 줄바꿈은 바꾸지 않는다.
// 파일 끝에 넣고 원래 끝이 줄바꿈이 아니면, 앞줄에만 줄바꿈을 붙여 새 줄이 파일 끝을 넘기지 않는다.
function insertLine(lines: string[], endings: string[], at: number, text: string) {
  const atEnd = at >= lines.length
  const prev = at > 0 ? endings[at - 1] : undefined
  const neighbor = endings[at] || prev || "\n"
  if (at > 0 && prev === "") endings[at - 1] = neighbor
  lines.splice(at, 0, text)
  endings.splice(at, 0, atEnd && !prev ? "" : neighbor)
}

function splitLinkTarget(target: string): { path: string; suffix: string } | null {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("/")) return null
  const hash = target.indexOf("#")
  const before = hash < 0 ? target : target.slice(0, hash)
  const pathPart = before.replace(/\?.*$/, "")
  if (!pathPart) return null
  return { path: decode(unescapeMarkdown(pathPart)), suffix: before.slice(pathPart.length) + (hash < 0 ? "" : target.slice(hash)) }
}

function resolveRepo(fromFile: string, pathPart: string): string | null {
  const norm = posix.normalize(posix.join(posix.dirname(fromFile), pathPart))
  // 저장소 밖(`../other/x.md`)도 같은 파일을 가리키게 다시 쓰려면 경로를 남긴다. 절대 경로만 제외한다.
  if (posix.isAbsolute(norm)) return null
  return norm
}

function linkTo(fromFile: string, toFile: string, suffix: string): string {
  // `..` 로 저장소 밖으로 나간 깊이는 절대 경로로 접으면 사라진다. 나간 깊이를 따로 세어 앞에 붙인다.
  const parts = toFile.split("/")
  let up = 0
  while (parts[up] === "..") up++
  const rest = parts.slice(up).join("/")
  const base = "/n"
  const fromDir = posix.dirname(posix.join(base, fromFile))
  let relPath = posix.relative(fromDir, rest ? posix.join(base, rest) : base)
  if (up > 0) {
    const extra = Array.from({ length: up }, () => "..").join("/")
    relPath = relPath === "" ? extra : `${extra}/${relPath}`
  }
  const dir = toFile.endsWith("/")
  if (relPath === "") return (dir ? "./" : ".") + suffix
  const encoded = relPath.split("/").map(encodeLinkPart).join("/")
  return encoded + (dir && !encoded.endsWith("/") ? "/" : "") + suffix
}

// 이미지를 감싼 링크는 바깥과 안쪽 대상을 모두 본다. 대상 앞의 공백과 줄바꿈도 건너뛴다.
function rewriteVisibleLine(raw: string, shown: string, map: (target: string) => string | null): { text: string; edits: { at: number; target: string }[] } {
  const spans: { at: number; target: string; next: string }[] = []
  for (const [start, end] of bracketEnds(raw)) {
    if (shown[start] !== "[" || raw[end + 1] !== "(") continue
    const destination = inlineDestination(raw, end + 2)
    if (!destination?.target) continue
    let at = end + 2
    while (at < raw.length && /\s/.test(raw[at])) at++
    if (raw[at] === "<") at++
    if (raw.slice(at, at + destination.target.length) !== destination.target) continue
    const next = map(destination.target)
    if (next === null) continue
    spans.push({ at, target: destination.target, next })
  }
  spans.sort((x, y) => x.at - y.at)
  let out = ""
  let cursor = 0
  const edits: { at: number; target: string }[] = []
  for (const span of spans) {
    if (span.at < cursor) continue
    out += raw.slice(cursor, span.at) + span.next
    cursor = span.at + span.target.length
    edits.push({ at: span.at, target: span.next })
  }
  return { text: out + raw.slice(cursor), edits }
}

function rewriteDocument(text: string, map: (target: string) => string | null): { text: string; edits: LinkEdit[] } {
  const { lines, endings } = splitLines(text)
  const hidden = hiddenFlags(lines)
  const shown = visibleForLinks(lines, hidden)
  const edits: LinkEdit[] = []
  const out = lines.slice()
  let i = 0
  while (i < lines.length) {
    if (hidden[i] || lines[i].trim() === "") {
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && !hidden[j + 1] && lines[j + 1].trim() !== "") j++
    const raw = lines.slice(i, j + 1).join("\n")
    const rewritten = rewriteVisibleLine(raw, shown.slice(i, j + 1).join("\n"), (target) => {
      const next = map(target)
      return next === null || next === target ? null : next
    })
    const parts = rewritten.text.split("\n")
    if (parts.length === j - i + 1) {
      for (let n = 0; n < parts.length; n++) out[i + n] = parts[n]
      for (const edit of rewritten.edits) edits.push({ line: i + raw.slice(0, edit.at).split("\n").length, target: edit.target })
    }
    i = j + 1
  }
  for (let index = 0; index < out.length; index++) {
    if (hidden[index]) continue
    const def = REFERENCE_DEF.exec(out[index])
    if (!def) continue
    // 제목 안 링크를 먼저 고쳐도 정의 대상은 그 앞에 있어 자리가 같다. 제목에 같은 경로가 있어도 대상을 고른다.
    const head = def[0].indexOf("]:")
    if (head < 0) continue
    const gap = /^\s*/.exec(def[0].slice(head + 2))?.[0].length ?? 0
    const at = def.index + head + 2 + gap
    if (out[index].slice(at, at + def[2].length) !== def[2]) continue
    const shownLine = shown[index] ?? ""
    if (shownLine[at] === undefined || shownLine[at] === " ") continue
    const bare = def[2].replace(/^<|>$/g, "")
    const next = map(bare)
    if (next === null || next === bare) continue
    const wrapped = def[2].startsWith("<") ? `<${next}>` : next
    out[index] = out[index].slice(0, at) + wrapped + out[index].slice(at + def[2].length)
    edits.push({ line: index + 1, target: next })
  }
  return { text: joinLines(out, endings), edits }
}

// 디렉터리가 바뀌어도 같은 파일을 가리키게 상대 경로만 고친다. 이미 맞으면 글자를 바꾸지 않는다.
function mapShifted(oldFile: string, newFile: string): (target: string) => string | null {
  return (target) => {
    const local = splitLinkTarget(target)
    if (!local) return null
    let resolved = resolveRepo(oldFile, local.path)
    if (resolved === null) return null
    if (resolved === oldFile) resolved = newFile
    if (resolveRepo(newFile, local.path) === resolved) return null
    const next = linkTo(newFile, resolved, local.suffix)
    return next === target ? null : next
  }
}

// 대상 경로가 그 파일인 Markdown 링크의 줄과 링크 대상. 코드 블록, 코드 스팬, HTML 주석 안은 빼 둔다
function linksToFile(text: string, fromFile: string, targetFile: string): LinkEdit[] {
  const { lines } = splitLines(text)
  const hidden = hiddenFlags(lines)
  const shown = visibleForLinks(lines, hidden)
  const found: LinkEdit[] = []
  const see = (line: number, target: string) => {
    const local = splitLinkTarget(target)
    if (local && resolveRepo(fromFile, local.path) === targetFile) found.push({ line, target })
  }
  lines.forEach((raw, index) => {
    if (hidden[index]) return
    const shownLine = shown[index] ?? ""
    const def = REFERENCE_DEF.exec(raw)
    if (!def) return
    const at = def.index + def[0].lastIndexOf(def[2])
    if (shownLine[at] !== undefined && shownLine[at] !== " ") see(index + 1, def[2].replace(/^<|>$/g, ""))
  })
  let i = 0
  while (i < lines.length) {
    if (hidden[i] || lines[i].trim() === "") {
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && !hidden[j + 1] && lines[j + 1].trim() !== "") j++
    const raw = lines.slice(i, j + 1).join("\n")
    const shownPara = shown.slice(i, j + 1).join("\n")
    for (const [start, end] of bracketEnds(raw)) {
      if (shownPara[start] !== "[" || raw[end + 1] !== "(") continue
      const destination = inlineDestination(raw, end + 2)
      if (destination?.target) see(i + raw.slice(0, start).split("\n").length, destination.target)
    }
    i = j + 1
  }
  return found
}

// 대상 경로가 옛 파일인 링크만 새 경로로 고친다. 링크 글의 번호는 보지 않는다.
function mapIncoming(fromFile: string, oldFile: string, newFile: string): (target: string) => string | null {
  return (target) => {
    if (oldFile === newFile) return null
    const local = splitLinkTarget(target)
    if (!local) return null
    if (resolveRepo(fromFile, local.path) !== oldFile) return null
    const next = linkTo(fromFile, newFile, local.suffix)
    return next === target ? null : next
  }
}

function userPath(root: string, raw: string): string {
  const relPath = rel(root, resolve(root, raw))
  if (!relPath || relPath.startsWith("..")) throw new UsageError(`저장소 안 경로가 아니다: ${raw}`)
  return relPath
}

function requireAdr(repo: Repo, path: string, label: string): AdrFile {
  const found = repo.adrs.find((adr) => adr.path === path)
  if (!found) throw new UsageError(`${label} ADR 폴더의 ADR 파일이 아니다: ${path}`)
  return found
}

function archiveDest(adr: AdrFile, opts: Options): string {
  if (opts.flat || opts.delete) return adr.path
  const prefix = archivePrefix(adr.dir, opts)
  if (adr.path.startsWith(prefix)) return adr.path
  return `${prefix}${posix.basename(adr.path)}`
}

function isAdrIndex(repo: Repo, path: string) {
  return repo.adrDirs.some((dir) => path === `${dir}/INDEX.md`)
}

function setSuperseded(text: string): { text: string; line: number | null; changed: boolean } {
  const { lines, endings } = splitLines(text)
  const hidden = hiddenFlags(lines)
  for (let i = 0; i < lines.length; i++) {
    if (hidden[i]) continue
    const matched = STATUS.exec(lines[i])
    if (!matched) continue
    if (matched[1] === "superseded") return { text, line: null, changed: false }
    lines[i] = lines[i].replace(STATUS, "- **status**: `superseded`")
    return { text: joinLines(lines, endings), line: i + 1, changed: true }
  }
  const heading = lines.findIndex((line, index) => !hidden[index] && /^ {0,3}#{1,6}\s/.test(line.replace(BOM, "")))
  const insertAt = heading < 0 ? 0 : heading + 1
  insertLine(lines, endings, insertAt, "- **status**: `superseded`")
  return { text: joinLines(lines, endings), line: insertAt + 1, changed: true }
}

// 주석 밖에 남은 글. 코드 블록 줄은 이미 비워 그 안의 `-->` 가 주석을 닫지 않는다. 주석만 있는 줄은 빈 줄로 두지 않는다.
function commentEdges(lines: string[]): { outside: string; commentOnly: boolean }[] {
  const lastEnd = lines.findLastIndex((line) => line.includes("-->"))
  let inComment = false
  return lines.map((line, index) => {
    let out = ""
    let commented = inComment
    let at = 0
    while (at < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", at)
        if (end < 0) break
        inComment = false
        at = end + 3
        continue
      }
      const ticks = /^`+/.exec(line.slice(at))?.[0]
      if (ticks) {
        const close = [...line.slice(at + ticks.length).matchAll(/`+/g)].find(([run]) => run === ticks)
        const span = close ? line.slice(at, at + ticks.length + close.index + ticks.length) : ticks
        out += line.slice(at, at + span.length)
        at += span.length
        continue
      }
      if (line.startsWith("<!--", at) && (line.includes("-->", at + 4) || index < lastEnd)) {
        inComment = commented = true
        at += 4
        continue
      }
      out += line[at++]
    }
    return { outside: out, commentOnly: commented && out.trim() === "" }
  })
}

function markerPointsAt(text: string, fromFile: string, targetPath: string): boolean {
  const { lines } = splitLines(text)
  const hidden = hiddenFlags(lines)
  // 링크는 주석을 빼기 전의 줄에서 찾는다. 주석만 있는 줄을 빈 줄로 두면 `-->[ADR]` 처럼 붙여 쓴 링크를 놓친다.
  const shown = maskedLines(lines, hidden)
  const edges = commentEdges(shown)
  let inReplaced = false
  let found = false
  const buf: string[] = []
  const flush = () => {
    if (!found) {
      for (const link of inlineLinks(withoutComments(buf.join("\n")))) {
        if (!/ADR-[A-Za-z]*\d/.test(link.text)) continue
        const local = splitLinkTarget(link.target)
        if (local && resolveRepo(fromFile, local.path) === targetPath) found = true
      }
    }
    buf.length = 0
  }
  for (let i = 0; i < lines.length; i++) {
    if (hidden[i]) {
      flush()
      inReplaced = false
      continue
    }
    const line = shown[i] ?? ""
    const edge = edges[i]?.outside ?? ""
    // `- ` 와 `# ` 로 항목을 끊는 검사는 주석 밖에 남은 글만 본다. 주석 안의 목록 표시와 제목은 항목을 잇는다.
    // 빈 줄 다음 칸 0의 줄은 주석만 있어도 항목 밖이다. 주석 밖 글만 보면 다음 문단의 링크를 항목으로 읽는다.
    if (REPLACED_PART.test(edge)) inReplaced = true
    else if (edge.startsWith("- ") || /^#{1,6}\s/.test(edge)) inReplaced = false
    else if (i > 0 && (shown[i - 1] ?? "").trim() === "" && /^\S/.test(line)) inReplaced = false
    if (!inReplaced || line.trim() === "") {
      flush()
      continue
    }
    buf.push(line)
  }
  flush()
  return found
}

function insertMarker(text: string, fromFile: string, adr: AdrFile): { text: string; line: number } {
  const { lines, endings } = splitLines(text)
  const hidden = hiddenFlags(lines)
  const sentence = `- **대체된 부분**: [${adr.id}](${linkTo(fromFile, adr.path, "")}) 가 이 결정을 대체한다.`
  const find = (re: RegExp) => lines.findIndex((line, index) => !hidden[index] && re.test(line))
  let at = find(/^- \*\*결정\*\*:/)
  // 결정이 여러 줄이면 이어지는 문장과 하위 목록이 끝난 뒤에 넣는다. 아니면 결정의 링크가 대체된 부분으로 읽힌다
  if (at >= 0) {
    const item = (line: string) => /^(?:[-*+]|\d+[.)])\s/.test(line) || /^ {0,3}#{1,6}\s/.test(line)
    while (at + 1 < lines.length) {
      const next = lines[at + 1]
      // 코드 블록 안의 줄은 항목 경계가 아니다. 펜스 안의 제목이나 목록 표시를 보고 멈추지 않는다
      if (hidden[at + 1] && at > 0 && (hidden[at] || lines[at].trim() !== "")) at++
      else if (next.trim() !== "" && !item(next)) at++
      else if (next.trim() === "" && /^\s+\S/.test(lines[at + 2] ?? "")) at += 2
      else break
    }
  }
  if (at < 0) at = find(STATUS)
  if (at < 0) at = find(/^ {0,3}#{1,6}\s/)
  const insertAt = at < 0 ? lines.length : at + 1
  insertLine(lines, endings, insertAt, sentence)
  return { text: joinLines(lines, endings), line: insertAt + 1 }
}

function previewIndexes(repo: Repo, opts: Options, from: string, dest: string, texts: Map<string, string>) {
  const text = new Map(repo.text)
  for (const [path, value] of texts) text.set(path, value)
  if (dest !== from) text.delete(from)
  const next: Repo = {
    ...repo,
    text,
    adrs: repo.adrs.map((adr) => (adr.path === from ? { ...adr, path: dest } : adr)),
    markdown: repo.markdown.map((path) => (path === from ? dest : path)),
    dirs: new Map(),
  }
  const metas = metasOf(next)
  return repo.adrDirs.map((dir) => {
    const content = indexFor(next, dir, metas, opts)
    const path = `${dir}/INDEX.md`
    const have = isFile(join(repo.root, path)) ? readFileSync(join(repo.root, path), "utf8") : null
    return { path, content, changed: have !== content }
  })
}

function applySupersede(root: string, from: string, dest: string, texts: Map<string, string>, indexes: { path: string; content: string; changed: boolean }[]) {
  if (dest !== from) {
    const body = texts.get(dest)
    if (body === undefined) throw new UsageError("옮길 내용이 없다")
    mkdirSync(dirname(join(root, dest)), { recursive: true })
    writeFileSync(join(root, dest), body)
    unlinkSync(join(root, from))
  } else if (texts.has(from)) writeFileSync(join(root, from), texts.get(from)!)
  for (const [path, body] of texts) {
    if (path === dest || path === from) continue
    writeFileSync(join(root, path), body)
  }
  for (const index of indexes) {
    if (!index.changed) continue
    mkdirSync(dirname(join(root, index.path)), { recursive: true })
    writeFileSync(join(root, index.path), index.content)
  }
}

function previewWithout(repo: Repo, opts: Options, from: string) {
  const text = new Map(repo.text)
  text.delete(from)
  const next: Repo = {
    ...repo,
    text,
    adrs: repo.adrs.filter((adr) => adr.path !== from),
    markdown: repo.markdown.filter((path) => path !== from),
    dirs: new Map(),
  }
  const metas = metasOf(next)
  return repo.adrDirs.map((dir) => {
    const content = indexFor(next, dir, metas, opts)
    const path = `${dir}/INDEX.md`
    const have = isFile(join(repo.root, path)) ? readFileSync(join(repo.root, path), "utf8") : null
    return { path, content, changed: have !== content }
  })
}

function applyDelete(root: string, from: string, indexes: { path: string; content: string; changed: boolean }[]) {
  unlinkSync(join(root, from))
  for (const index of indexes) {
    if (!index.changed) continue
    mkdirSync(dirname(join(root, index.path)), { recursive: true })
    writeFileSync(join(root, index.path), index.content)
  }
}

function deleteSuperseded(root: string, opts: Options, repo: Repo, from: string): string[] {
  const generated = opts.index === "generated"
  const reports: Report[] = [{ path: from, line: 1, code: "ADR_DELETE", message: "파일을 지운다" }]
  for (const path of repo.markdown) {
    if (path === from || (generated && isAdrIndex(repo, path))) continue
    for (const edit of linksToFile(read(repo, path), path, from)) reports.push({ path, line: edit.line, code: "LINK_LEFT", message: edit.target })
  }
  const indexes = generated ? previewWithout(repo, opts, from) : []
  for (const index of indexes) {
    if (index.changed) reports.push({ path: index.path, line: 1, code: "INDEX_WRITE", message: "색인을 다시 만든다" })
  }
  reports.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)))
  if (!opts.dryRun) {
    if (!committedSame(root, from)) throw new UsageError(`${from}: 커밋하지 않은 변경이 있어 지우지 않는다`)
    applyDelete(root, from, indexes)
  }
  return reports.map((item) => `${item.path}:${item.line}: ${item.code} ${item.message}`)
}

function runSupersede(root: string, opts: Options): string[] {
  const spec = opts.supersede
  if (!spec) throw new UsageError("supersede 는 옛 ADR 경로와 --by 가 필요하다")
  const from = userPath(root, spec.from)
  const by = userPath(root, spec.by)
  if (from === by) throw new UsageError("옛 경로와 새 경로가 같다")
  const repo = loadRepo(root, opts.adrDirs)
  const oldAdr = requireAdr(repo, from, "옛 경로는")
  const newAdr = requireAdr(repo, by, "새 경로는")
  if (opts.delete) return deleteSuperseded(root, opts, repo, from)
  const dest = archiveDest(oldAdr, opts)
  if (dest !== from && isFile(join(root, dest))) throw new UsageError(`보관 경로에 이미 파일이 있다: ${dest}`)

  // 색인 생성을 켠 저장소만 색인을 다시 만든다. 아니면 사람이 쓴 INDEX.md 도 다른 문서처럼 링크만 고친다
  const generated = opts.index === "generated"
  const reports: Report[] = []
  const original = read(repo, from)
  const shifted = rewriteDocument(original, mapShifted(from, dest))
  for (const edit of shifted.edits) reports.push({ path: from, line: edit.line, code: "LINK_REWRITE", message: edit.target })
  const status = setSuperseded(shifted.text)
  if (status.changed && status.line) reports.push({ path: from, line: status.line, code: "SUPERSEDE_STATUS", message: "status 를 superseded 로 바꾼다" })
  let body = status.text
  if (!markerPointsAt(body, dest, newAdr.path)) {
    const inserted = insertMarker(body, dest, newAdr)
    body = inserted.text
    reports.push({ path: from, line: inserted.line, code: "SUPERSEDE_MARKER", message: `${newAdr.id} 링크를 대체된 부분에 넣는다` })
  }
  const texts = new Map<string, string>()
  if (body !== original || dest !== from) texts.set(dest, body)
  if (dest !== from) reports.push({ path: from, line: 1, code: "ADR_MOVE", message: dest })
  for (const path of repo.markdown) {
    if (path === from || (generated && isAdrIndex(repo, path))) continue
    const rewritten = rewriteDocument(read(repo, path), mapIncoming(path, from, dest))
    if (rewritten.edits.length === 0) continue
    texts.set(path, rewritten.text)
    for (const edit of rewritten.edits) reports.push({ path, line: edit.line, code: "LINK_REWRITE", message: edit.target })
  }
  // 깨진 글자로 읽은 내용을 다시 쓰면 원래 글자를 되찾을 수 없다
  const unreadable = [from, ...texts.keys()].filter((path) => repo.notUtf8.has(path))
  if (unreadable.length) throw new UsageError(`${[...new Set(unreadable)].join(", ")}: UTF-8 이 아니어서 고칠 수 없다. UTF-8 로 바꾼 뒤 다시 부른다`)
  const indexes = generated ? previewIndexes(repo, opts, from, dest, texts) : []
  for (const index of indexes) {
    if (index.changed) reports.push({ path: index.path, line: 1, code: "INDEX_WRITE", message: "색인을 다시 만든다" })
  }
  reports.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)))
  if (!opts.dryRun) applySupersede(root, from, dest, texts, indexes)
  return reports.map((item) => `${item.path}:${item.line}: ${item.code} ${item.message}`)
}

export function main(argv: string[]): number {
  try {
    const top = git(process.cwd(), ["rev-parse", "--show-toplevel"])
    if (top === null) throw new UsageError("git 저장소 안에서 실행한다")
    const root = top.trim()
    const opts = parseArgs(argv, readOverlayDefaults(root))
    if (opts.command === "supersede") {
      const lines = runSupersede(root, opts)
      if (lines.length) write(1, `${lines.join("\n")}\n`)
      if (opts.dryRun) {
        write(2, "dry-run: 파일을 쓰지 않았다\n")
        return 0
      }
      const result = runCheck(root, { ...opts, command: "check" })
      if (result.lines.length) write(1, `${result.lines.join("\n")}\n`)
      for (const line of result.notice) write(2, `${line}\n`)
      for (const line of result.warnings) write(2, `경고: ${line}\n`)
      write(2, `검사한 Markdown: ${result.checked}개, ADR 폴더: ${result.adrDirs}개\n`)
      return result.failed ? 1 : 0
    }
    if (opts.command === "write-index") {
      for (const path of runWriteIndex(root, opts)) write(2, `썼다: ${path}\n`)
      return 0
    }
    const result = runCheck(root, opts)
    if (result.lines.length) write(1, `${result.lines.join("\n")}\n`)
    for (const line of result.notice) write(2, `${line}\n`)
    for (const line of result.warnings) write(2, `경고: ${line}\n`)
    write(2, `검사한 Markdown: ${result.checked}개, ADR 폴더: ${result.adrDirs}개\n`)
    return result.failed ? 1 : 0
  } catch (error) {
    write(2, `adr-docs: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

// process.exit 는 파이프에 아직 쓰지 못한 출력을 버린다. 종료 코드만 두고 이벤트 루프가 비우게 한다
if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
