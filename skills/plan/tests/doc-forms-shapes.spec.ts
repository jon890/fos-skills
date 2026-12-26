// 구조 문서의 파일과 클래스 목록, 스키마 문서의 필드 목록이 모양이나 머리 칸을 바꿔도 막히는지 본다.
// 막는 예마다 비슷하지만 정상인 예를 함께 둔다. 명령과 기준 비교는 doc-forms.spec.ts 가 본다.
// plan 은 팀으로 내보내는 스킬이라 Node 내장 모듈과 자기 폴더만 import 한다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { compareDoc, kindByPath } from "../scripts/doc-forms.ts"

const table = (head: string, ...rows: string[]) => [`| ${head} |`, `|${" --- |".repeat(head.split("|").length)}`, ...rows.map((row) => `| ${row} |`)].join("\n")
const block = (lang: string, ...lines: string[]) => ["```" + lang, ...lines, "```"].join("\n")

const INDEX = table("담는 것 | 정의", "주문 | [Order](../src/Order.java)")
const schema = (extra: string, index = INDEX) => `# 저장 형식\n\n## 관리 원칙\n\n형식을 바꾸면 마이그레이션을 더한다.\n\n${extra}\n\n## 저장 형식 목차\n\n${index}\n\n<!-- 문서 양식: data-schema -->\n`

const structure = (extra: string, title = "주요 구성") =>
  `# 코드 구조\n\n## 디렉터리 배치\n\n${table("폴더 | 넣는 것", "`src/` | 실행 코드")}\n\n## 새 파일을 둘 자리\n\n기능 폴더에 둔다.\n\n## 의존 방향\n\n안쪽만 import 한다.\n\n## 이름 규칙\n\n테스트는 \`*.spec.ts\` 다.\n\n## ${title}\n\n${extra}\n\n<!-- 문서 양식: code-architecture -->\n`

const DIRS = new Set(["src", "app", "src/order", "src/main/java/com/shop/commerce/order"])
const isDir = (path: string) => DIRS.has(path.replace(/\/$/, ""))
const schemaCodes = (text: string) => compareDoc("docs/data-schema.md", text, null, isDir).violations.map((v) => v.code)
const structureCodes = (text: string) => compareDoc("docs/code-architecture.md", text, null, isDir).violations.map((v) => v.code)

function cases(codes: (extra: string) => string[], code: string, bad: [string, string][], good: [string, string][]) {
  for (const [name, extra] of bad) test(`막는다: ${name}`, () => assert.deepEqual([...new Set(codes(extra))], [code], extra))
  for (const [name, extra] of good) test(`통과한다: ${name}`, () => assert.deepEqual(codes(extra), [], extra))
}

describe("스키마 문서의 필드 표", () => {
  cases(
    (extra) => schemaCodes(schema(extra)),
    "FORM_FIELD",
    [
      ["머리가 이름, 타입, 설명이다", table("이름 | 타입 | 설명", "id | bigint | 번호", "status | OrderStatus | 상태")],
      ["머리가 Name, Type, Null 이다", table("Name | Type | Null", "id | bigint | NO", "memo | text | YES")],
      ["머리가 표, 칸과 타입, 필수와 제약이다", table("표 | 칸과 타입 | 필수와 제약", "orders | id bigint, status varchar(20) | id 필수")],
      ["머리가 칸 이름과 제약이다", table("칸 이름과 제약 | 뜻", "`status` NOT NULL | 상태")],
      ["머리가 주요 필드이고 칸에 이름을 늘어놓았다", table("표 | 주요 필드", "orders | id, status, created_at")],
      ["주요 컬럼에 대문자 이름을 늘어놓았다", table("표 | 주요 컬럼", "ORDERS | ORDER_ID, ORDER_STATUS, CREATED_AT")],
      ["머리를 바꿨지만 칸이 이름과 타입이다", table("항목 | 값 | 뜻", "`id` | `bigint` | 번호", "`status` | `varchar(20) NOT NULL` | 상태")],
      ["타입을 유니온과 배열로 적었다", table("항목 | 모양", "name | `string \\| null`", "tags | `string[]`")],
      ["타입이 앞 칸에 있다", table("형태 | 대상", "UUID | id", "Long | userId")],
      ["타입을 한국어로 적었다", table("항목 | 값", "name | 문자열", "count | 정수")],
      ["타입 자리에 제약만 적었다", table("항목 | 조건", "id | PK", "email | NOT NULL, UNIQUE")],
      ["이름을 한국어로 적었다", table("이름 | 타입", "주문 번호 | bigint")],
      ["대문자로 시작하는 이름과 필수 여부를 적었다", table("이름 | 필수 | 뜻", "ID | O | 번호")],
      ["머리가 칸 타입이고 필드 이름을 적었다", table("항목 | 칸 타입", "id | bigint")],
      ["이름과 필수 여부만 적었다", table("이름 | 필수 | 뜻", "id | O | 번호", "memo | X | 메모")],
      ["한 칸에 이름과 타입의 짝을 늘어놓았다", table("표 | 담는 값", "orders | id bigint, status varchar(20)", "users | `id: uuid`, `name: string`")],
      ["짝을 괄호와 줄바꿈으로 적었다", table("표 | 담는 값", "orders | id(bigint)<br>status(varchar(20))")],
      ["표 이름을 정의로 링크하고 칸을 적었다", table("표 | 칸과 타입", "[orders](../src/Order.java) | id bigint")],
      ["설정 값으로도 쓰는 타입이 섞였다", table("항목 | 모양 | 뜻", "id | number | 번호", "name | string | 이름", "createdAt | Date | 만든 때")],
      ["Go 의 타입을 적었다", table("Name | Type | Description", "ID | int64 | 번호", "Memo | *string | 메모", "CreatedAt | time.Time | 만든 때", "Items | []OrderItem | 품목")],
    ],
    [
      ["설정 값의 뜻을 적은 표", table("설정 | 값 | 뜻", "format | json | JSON 으로 저장한다", "order_by | date | 날짜로 정렬한다")],
      ["이름과 설명만 있는 표", table("이름 | 설명", "orders | 주문을 담는다")],
      ["값의 종류마다 쓸 타입을 정한 표", table("값의 종류 | 쓸 타입", "시각 | `timestamptz`", "돈 | `numeric(19, 2)`")],
      ["언어의 타입과 DB 타입을 맞춘 표", table("Java 타입 | DB 타입", "`Long` | `bigint`", "`LocalDateTime` | `timestamptz`")],
      ["이름 끝마다 쓸 타입을 정한 표", table("이름 끝 | 타입", "`_at` | `timestamptz`", "`*_id` | `bigint`")],
      ["형식을 바꾸는 절차를 적은 표", table("바꾸는 것 | 할 일", "칸을 더한다 | nullable 로 더하고 채운 뒤 NOT NULL 로 바꾼다", "타입을 바꾼다 | 새 칸을 만들어 옮긴다")],
      ["정의로 가는 표의 머리가 이름과 타입이다", table("이름 | 타입 | 정의", "주문 | Entity | [Order](../src/Order.java)")],
      ["머리가 필드 정의이고 정의로 링크한다", table("담는 것 | 필드 정의", "주문 | [Order](../src/Order.java)")],
      ["저장소 이름을 적은 표", table("저장소 | 용도", "PostgreSQL | 주문", "Redis | 세션")],
      ["저장소의 종류를 적은 표", table("이름 | 타입 | 용도", "orders-db | PostgreSQL | 주문", "session | Redis | 세션")],
      ["설정의 타입과 기본값", table("설정 | 타입 | 기본값", "`batch.size` | int | 100")],
      ["설정 값이 타입 이름과 같다", table("설정 | 값 | 뜻", "`id_generator` | `uuid` | 번호를 만드는 방법")],
      ["설정 속성과 값", table("설정 속성 | 값", "`spring.jpa.hibernate.ddl-auto` | `validate`")],
      ["대상마다 쓸 타입을 정한 표", table("대상 | 타입", "ID | `bigint`", "시각 | `timestamptz`")],
      ["영어로 적은 값의 종류", table("Value | Type", "Money | `numeric(19,4)`", "Timestamp | `timestamptz`")],
      ["필요한 파일과 저장소", `${table("이름 | 필수 | 뜻", "`up.sql` | O | 적용", "`down.sql` | X | 되돌리기")}\n\n${table("이름 | 필수 | 용도", "PostgreSQL | O | 주문", "Redis | X | 캐시")}`],
      ["둘째 머리가 칸 타입인 타입 규칙", table("값의 종류 | 칸 타입", "시각 | `timestamptz`", "돈 | `numeric(19,2)`")],
      ["둘째 머리가 Column type 인 타입 규칙", table("Kind | Column type", "Money | `numeric(19,4)`")],
      ["접미사마다 쓸 타입", table("접미사 | 타입", "`At` | `timestamptz`")],
    ],
  )
})

describe("스키마 문서의 코드 블록", () => {
  cases(
    (extra) => schemaCodes(schema(extra)),
    "FORM_FIELD",
    [
      ["zod 객체", block("ts", "export const Order = z.object({", "  id: z.string(),", "})")],
      ["이름을 바꿔 부른 zod 객체", block("ts", "export const Order = zod.object({", "  id: zod.string(),", "})")],
      ["줄을 나눈 zod 객체", block("ts", "export const Order = z", "  .object({ id: z.string() })")],
      ["drizzle 테이블", block("ts", "export const orders = pgTable('orders', {", "  id: serial('id'),", "})")],
      ["mongoose 스키마", block("js", "const orderSchema = new mongoose.Schema({", "  status: String,", "})")],
      ["Python 클래스", block("python", "class Order:", "    id = 1")],
      ["본문이 없는 Python 클래스", block("python", "class Order:")],
      ["Rust 구조체", block("rust", "pub struct Order {", "    id: i64,", "}")],
      ["이름과 타입만 늘어놓은 글", block("", "id bigint", "status varchar(20) NOT NULL")],
      ["들여쓴 코드 블록의 첫 줄에 적은 선언", "    interface Order {\n        id: string\n    }"],
    ],
    [
      ["바꾸는 예로 적은 SQL", block("sql", "ALTER TABLE orders", "  ADD COLUMN memo text,", "  ADD COLUMN paid_at timestamptz;")],
      ["괄호로 묶어 칸을 더하는 SQL", block("sql", "ALTER TABLE orders ADD (", "  memo varchar2(200),", "  paid_at timestamp", ");")],
      ["마이그레이션 명령", block("bash", "npx prisma migrate dev --name add_order")],
      ["정의를 불러 쓰는 코드", block("ts", 'const order = Order.parse(JSON.parse(readFileSync(path, "utf8")))')],
      ["설정 파일의 예", block("yaml", "spring:", "  jpa:", "    ddl-auto: validate")],
    ],
  )
})

describe("구조 문서의 파일과 클래스 표", () => {
  cases(
    (extra) => structureCodes(structure(extra)),
    "FORM_FILE",
    [
      ["머리가 서비스이고 칸이 클래스다", table("서비스 | 역할", "`OrderService` | 주문을 만든다", "PaymentService | 결제한다")],
      ["클래스를 여럿 적었다", table("기능 | 역할", "`OrderService`, `OrderRepository` | 주문")],
      ["클래스 앞에 패키지나 폴더를 적었다", table("구성 | 역할", "com.shop.order.OrderService | 주문", "order/PaymentClient | 결제")],
      ["클래스의 메서드를 적었다", table("구성 | 역할", "`OrderService.create()` | 주문을 만든다")],
      ["한국어 이름 옆에 클래스를 적었다", table("구성 | 역할", "주문 서비스(`OrderService`) | 주문을 만든다")],
      ["머리가 엔티티이고 칸이 한 낱말 클래스다", table("엔티티 | 역할", "Order | 주문")],
      ["머리가 주요 클래스다", table("주요 클래스 | 역할", "Order | 주문")],
      ["머리가 역할, 파일이다", table("역할 | 파일", "주문 처리 | `OrderService.java`", "결제 | src/pay/pay.ts")],
      ["파일 칸의 머리를 바꿨다", table("하는 일 | 보는 곳", "주문 처리 | `OrderService.java`")],
      ["머리가 역할, 클래스다", table("역할 | 클래스", "주문 처리 | Order")],
      ["폴더 옆 칸에 파일을 적었다", table("폴더 | 파일 | 역할", "`src/order/` | `OrderService.java` | 주문 처리")],
      ["파일을 참조 링크로 적었다", `${table("구성 | 역할", "[주문][o] | 주문 처리")}\n\n[o]: ../src/OrderService.java`],
      ["파일 칸에 코드로 가는 링크를 적었다", table("역할 | 파일", "주문 처리 | [주문](../src/order.ts)")],
      ["첫 칸의 글에 빗금이 있다", table("역할 | 구현 파일", "주문 생성/취소 | `order.ts`")],
      ["파일 옆에 둘 곳을 더했다", table("기능 | 파일 | 둘 곳", "주문 | `order.ts` | `src/order/`")],
      ["서비스 표에 위치를 더했다", table("서비스 | 기능 | 위치", "OrderService | 주문 생성 | `src/order/`")],
      ["서비스 표에 업무 규칙과 의존을 더했다", table("서비스 | 업무 규칙 | 의존", "OrderService | 재고가 없으면 거절한다 | PaymentClient")],
      ["용도 표에 의존을 더했다", table("서비스 | 용도 | 의존", "`OrderService` | 주문을 만든다 | `PaymentClient`")],
      ["기능 표에 호출하는 곳을 더했다", table("서비스 | 기능 | 호출하는 곳", "`OrderService` | 주문 생성 | `OrderController`")],
      ["영어 역할 표에 의존을 더했다", table("Service | What it does | Depends on", "`OrderService` | Creates orders | `PaymentClient`")],
      ["역할 표에 부르는 곳을 더했다", table("서비스 | 역할 | 호출하는 곳", "OrderService | 주문 | 화면")],
      ["한국어 이름 옆에 적은 클래스가 둘이다", table("구성 | 역할", "주문 서비스(`OrderService`), 결제(`PaymentClient`) | 주문과 결제")],
      ["클래스 칸에 한국어 이름과 클래스를 적었다", table("역할 | 클래스", "주문 처리 | 주문 서비스(OrderService)")],
      ["클래스 칸에 한국어 이름과 한 낱말 클래스를 적었다", table("역할 | 클래스", "주문 처리 | 주문 서비스(Order)")],
      ["엔티티 칸에 한국어 이름과 한 낱말 클래스를 적었다", table("엔티티 | 역할", "주문(`Order`) | 주문을 담는다")],
      ["파일 칸의 머리만 원본으로 바꿨다", table("기능 | 원본", "주문 처리 | `order.ts`")],
      ["역할 표의 머리에 원본과 읽는 쪽을 썼다", table("역할 | 원본 | 읽는 쪽", "주문 처리 | `order.ts` | 화면")],
      ["원본 표에 역할 칸이 있다", table("값 | 원본 | 읽는 쪽 | 역할", "주문 | `order.ts` | 화면 | 주문을 만든다")],
      ["두 칸짜리 파일 표의 머리를 값과 원본으로 바꿨다", table("값 | 원본", "주문 처리 | `order.ts`")],
      ["원본 표의 첫 칸에 클래스나 파일을 늘어놓았다", table("값 | 원본 | 읽는 쪽", "OrderService | 주문 | 화면", "`pay.ts` | 결제 | 화면")],
      ["원본 표에 파일 칸을 따로 두었다", table("값 | 원본 | 읽는 쪽 | 파일", "주문 상태 | 주문 모듈 | 화면 | `order.ts`")],
    ],
    [
      ["폴더 역할 표", table("폴더 | 넣는 것 | 넣지 않는 것", "`src/api/` | HTTP 입출력 | 업무 규칙", "src/service | `src/service/index.ts` 만 밖에서 부른다 | HTTP 형식")],
      ["폴더 역할 표의 예시 칸", table("폴더 | 넣는 것 | 예", "`src/api/` | 컨트롤러 | `OrderController.java`", "`src/order` | 주문 | `order.ts`")],
      ["의존 방향 표", table("부르는 쪽 | 부를 수 있는 쪽", "Controller | Service", "OrderService | PaymentClient")],
      ["의존 규칙과 막는 검사", table("규칙 | 검사", "core 는 lib 를 부르지 않는다 | `boundary.spec.ts`")],
      ["규칙에서 검사로 링크한다", table("규칙 | 막는 것", "core 는 lib 를 부르지 않는다 | [경계 검사](../src/boundary.spec.ts)")],
      ["외부 서비스 표", table("서비스 | 부르는 폴더", "GitHub | `src/github/`", "PostgreSQL | `src/db/`", "RabbitMQ | `src/queue/`")],
      ["배포 단위 표", table("서비스 | 역할", "order-service | 주문", "worker | 예약 작업")],
      ["이름이 대문자로 시작하는 폴더 표", table("폴더 | 넣는 것", "OrderService/ | 주문", "ViewModels | 화면 상태")],
      ["새로 만드는 것과 자리", table("새로 만드는 것 | 둘 곳", "라우트 | `src/routes.ts`")],
      ["첫 칸이 문장이다", table("상황 | 할 일", "OrderService 를 밖에서 불러야 한다 | 공개 함수로 뺀다")],
      ["둘째 머리 칸이 의존을 말하는 표", table("모듈 | import 할 수 있는 모듈", "`OrderModule` | `PaymentModule`")],
      ["이유 칸이 있는 의존 표", table("계층 | 부를 수 있는 계층 | 이유", "ApplicationService | Repository | 트랜잭션")],
      ["막는 검사 칸이 있는 의존 표", table("모듈 | import 할 수 있는 모듈 | 막는 검사", "`OrderModule` | `PaymentModule` | `boundary.spec.ts`")],
      ["영어로 적은 의존 방향 표", table("Layer | May import", "ApplicationService | DomainService")],
      ["규칙과 막는 설정", table("Rule | Enforced by", "features must not import each other | `eslint.config.mjs`")],
      ["규칙과 확인하는 곳", table("규칙 | 확인하는 곳", "기능끼리 부르지 않는다 | `boundary.ts`")],
      ["첫 칸의 문장 속 괄호에 클래스가 있다", table("상황 | 처리", "로그인은 필터(JwtAuthFilter)를 거쳐 처리한다 | 토큰이 없으면 거절한다")],
      ["첫 칸의 괄호에 클래스가 아닌 한 낱말이 있다", table("구성 | 역할", "주문(Order) | 주문을 담는다")],
      ["첫 칸의 문장 끝 괄호에 클래스가 있다", table("상황 | 처리", "같은 요청은 거절한다(PaymentService) | 앞 결과를 준다")],
      ["값의 원본과 읽는 쪽", table("값 | 원본 | 읽는 쪽", "주문 상태의 순서 | `src/order/status.ts` | 화면", "할인율 | `config/discount.json` | `src/pay/price.ts`")],
      ["값의 원본 파일과 쓰는 곳", table("데이터 | 원본 파일 | 쓰는 곳 | 설명", "배송비 | [배송비](../config/fee.json) | 결제 | 지역마다 다르다")],
      ["영어로 적은 값의 원본", table("Value | Source of truth | Read by", "Order status | `src/order/status.ts` | web")],
    ],
  )

  // 필수 절과 그 하위 절에 둔 정상 예. 절의 이름이 뜻을 정한다
  const placed: [string, string, string][] = [
    ["의존 방향의 계층 표", "의존 방향", table("계층 | 밖에서 볼 수 있는 것", "ApplicationService | DomainService")],
    ["의존 방향의 목록", "의존 방향", "- `OrderModule`: `PaymentModule` 만 import 한다"],
    ["의존 방향의 엔티티 표", "의존 방향", table("엔티티 | 참조할 수 있는 엔티티", "Order | Product")],
    ["의존 방향의 클래스 칸", "의존 방향", table("계층 | 부를 수 있는 클래스", "Controller | ApplicationService")],
    ["설명 칸이 있는 의존 방향 표", "의존 방향", table("모듈 | import 할 수 있는 모듈 | 설명", "`OrderModule` | `PaymentModule` | 결제만 부른다")],
    ["규칙과 설정 파일", "의존 방향", table("규칙 | 설정 파일", "core 는 lib 를 부르지 않는다 | `eslint.config.mjs`")],
    ["규칙과 검사 파일의 링크", "의존 방향", table("규칙 | 검사 파일", "core 는 lib 를 부르지 않는다 | [경계 검사](../src/boundary.spec.ts)")],
    ["새 파일의 자리와 파일 이름", "새 파일을 둘 자리", table("종류 | 둘 곳 | 파일 이름", "서비스 | `src/order/` | `order.service.ts`")],
    ["새 파일의 자리와 설명", "새 파일을 둘 자리", table("종류 | 둘 곳 | 파일 이름 | 설명", "서비스 | `src/order/` | `order.service.ts` | 업무 규칙")],
    ["새 클래스의 자리와 설명", "새 파일을 둘 자리", table("종류 | 둘 곳 | 설명", "FeignClient | `src/client/` | 외부 호출")],
    ["새 파일을 둘 자리의 목록", "새 파일을 둘 자리", "- FeignClient: `src/client/` 에 둔다\n- `page.tsx`: 라우트 폴더에 둔다"],
    ["이름 규칙 하위 절의 파일 이름", "이름 규칙", `### 백엔드\n\n${table("종류 | 파일 이름", "서비스 | `order.service.ts`")}`],
    ["이름 규칙 하위 절의 클래스 이름", "이름 규칙", `### 백엔드\n\n${table("종류 | 클래스 이름", "서비스 | `OrderService`")}`],
    ["새 파일을 둘 자리 하위 절", "새 파일을 둘 자리", `### 프론트엔드\n\n${table("종류 | 위치", "라우트 정의 | `src/routes.ts`")}`],
    ["새 파일의 종류와 자리", "새 파일을 둘 자리", table("새 파일 | 둘 곳", "Controller | `src/api/`", "FeignClient | `src/client/`")],
    ["영어로 적은 새 파일의 자리", "새 파일을 둘 자리", table("New file | Location", "Route | `app/`")],
    ["화살촉으로 그린 의존 방향", "의존 방향", block("", "registry/index.ts ──import──▶ registry/feature.ts", "http/server.ts ──import──▶ registry/index.ts")],
  ]
  const inSection = (title: string, extra: string) => structure("설명.").replace(`## ${title}\n`, `## ${title}\n\n${extra}\n`)
  for (const [name, title, extra] of placed) test(`통과한다: ${name}`, () => assert.deepEqual(structureCodes(inSection(title, extra)), [], extra))

  test("막는다: 제목에 자리가 들었을 뿐인 절의 파일 목록과 표", () => {
    const text = `- \`order.ts\`: 주문을 만든다\n\n${table("기능 | 파일", "주문 | `order.ts`")}`
    assert.deepEqual(structureCodes(structure(text, "주요 파일의 자리")), ["FORM_FILE", "FORM_FILE"])
  })

  test("막는다: 필수 절에 둔 클래스 역할 표", () => {
    for (const title of ["의존 방향", "새 파일을 둘 자리"]) assert.deepEqual(structureCodes(inSection(title, table("서비스 | 역할", "OrderService | 주문"))), ["FORM_FILE"], title)
    for (const extra of [
      table("서비스 | 역할 | 위치", "OrderService | 주문을 만든다 | `src/order/`"),
      table("서비스 | 설명 | 위치", "OrderService | 주문을 만든다 | `src/order/`"),
      table("역할 | 파일 | 위치", "주문 처리 | `order.ts` | `src/order/`"),
    ])
      assert.deepEqual(structureCodes(inSection("새 파일을 둘 자리", extra)), ["FORM_FILE"], extra)
  })

  test("통과한다: 이름 규칙 표의 예시", () => {
    const naming = structure(table("종류 | 예", "서비스 | `OrderService.java`") + "\n\n" + table("예 | 규칙", "OrderService | 업무 규칙은 Service 로 끝난다"), "이름 규칙의 예")
    assert.deepEqual(structureCodes(naming), [])
  })

  test("소유 경계 절에서는 값과 원본만 적은 표도 통과하고 역할 표는 막는다", () => {
    assert.deepEqual(structureCodes(structure(table("값 | 원본", "주문 상태의 순서 | `src/order/status.ts`"), "소유 경계")), [])
    for (const extra of [table("기능 | 원본", "주문 처리 | `order.ts`"), table("값 | 파일", "주문 처리 | `order.ts`"), table("값 | 원본", "OrderService | 주문")])
      assert.deepEqual(structureCodes(structure(extra, "소유 경계")), ["FORM_FILE"], extra)
  })
})

describe("구조 문서의 파일 목록과 코드 블록", () => {
  cases(
    (extra) => structureCodes(structure(extra)),
    "FORM_FILE",
    [
      ["파일: 역할 목록", "- `OrderService.java`: 주문을 만든다\n- src/pay.ts: 결제한다"],
      ["굵게 적은 파일과 줄표", "- **`order.ts`** - 주문\n- **pay.ts:** 결제"],
      ["번호 목록과 하위 목록", "1. 주문\n   - `order.ts`: 주문을 만든다"],
      ["클래스: 역할 목록", "- `OrderService`: 주문을 만든다"],
      ["한국어 이름 옆에 클래스를 적은 목록", "- 주문 서비스(`OrderService`): 주문을 만든다\n- **외부 결제 연동**(PaymentClient) - 결제한다"],
      ["조사와 같은 글자로 끝나는 이름 옆에 클래스를 적은 목록", "- 마을(`VillageService`): 마을을 만든다\n- 가을 행사(EventService): 행사를 연다"],
      ["링크로 적은 파일 목록", "- [order.ts](../src/order.ts): 주문"],
      ["콜론을 붙여 쓰거나 괄호를 더한 목록", "- order.ts:주문을 만든다\n- `pay.ts` (결제): 결제한다"],
      ["역할에 이름과 옮긴다는 말이 있다", "- `order.ts`: 주문자 이름을 검증한다\n- `migrate.ts`: 옛 주문을 새 표로 옮긴다"],
      ["역할에 이름을 찾는다는 말이 있다", "- `user.ts`: 회원 이름을 찾아 준다"],
      ["역할에 바꿀 수 없다는 말이 있다", "- `pay.ts`: 결제한 주문을 바꿀 수 없게 막는다\n- `user.ts`: 회원 이름을 바꿀 수 없게 막는다"],
      ["가지 없이 파일을 늘어놓은 코드 블록", block("", "OrderService.java   주문", "PayService.java     결제")],
      ["폴더 경로와 함께 늘어놓은 코드 블록", block("text", "src/order/order.ts", "src/pay/pay.ts  # 결제")],
      ["언어를 적은 폴더 그림", block("bash", "src", "├── order.ts", "└── pay.ts")],
    ],
    [
      ["폴더 목록", "- `src/order/`: 주문\n- src/pay: 결제"],
      ["옮기면 안 되는 파일과 이유", "옮기면 안 되는 자리다.\n\n- `src/main.ts`, `src/worker.ts`: 배포 설정이 이 경로로 찾는다"],
      ["항목에 적은 옮기지 않는 이유", "- `src/main.ts`: 실행기가 경로로 찾으므로 옮기지 않는다"],
      ["경로를 바꾸면 안 되는 파일", "경로를 바꾸면 안 되는 파일이다.\n\n- `src/main.ts`: 배포 설정이 이 경로를 가리킨다"],
      ["옮겨서는 안 되는 파일", "다른 자리로 옮겨서는 안 되는 파일이다.\n\n- `src/main.ts`: 배포 설정이 이 경로를 가리킨다"],
      ["이름을 바꿀 수 없는 파일", "도구가 이름을 보고 찾으므로 바꿀 수 없는 파일이다.\n\n- `src/main.ts`: 배포 설정이 이 경로를 가리킨다"],
      ["항목에 적은 이름의 이유", "- `src/main.ts`: 배포 설정이 가리키므로 옮겨서는 안 된다\n- `next.config.js`: Next.js 가 이 이름을 찾는다"],
      ["항목에 적은 바꿀 수 없는 이유", "- `src/main.ts`: 배포 설정이 가리키므로 위치를 바꿀 수 없다\n- `next.config.js`: Next.js 가 찾는 이름이라 바꿀 수 없다"],
      ["자리를 바꿀 수 없는 파일", "아래 파일은 자리를 바꿀 수 없다.\n\n- `src/main.ts`: 배포 설정이 이 경로를 가리킨다"],
      ["파일 안의 키를 콜론으로 적은 규칙", "- `package.json:exports` 에 적은 경로만 밖에서 쓴다\n- `turbo.json:pipeline` 순서를 따른다"],
      ["영어로 적은 옮기면 안 되는 파일", "Do not move or rename these files.\n\n- `src/main.ts`: the deploy script reads this path"],
      ["파일을 다룬 규칙 문장", "- `src/main.ts` 는 조립만 한다.\n- **의존**: `package.json` 에 정확한 버전으로 둔다"],
      ["설명 문서로 가는 목록", "- [data-schema.md](data-schema.md): 저장 형식\n- `docs/flow.md`: 흐름"],
      ["계층 목록", "- Controller: 입력을 검증한다\n- GitHub: 배포를 맡는다"],
      ["명령을 적은 코드 블록", block("", "node scripts/build.ts", "node scripts/test.ts")],
      ["경로 하나를 보인 코드 블록", block("", "src/main/java/shop/order/OrderService.java")],
      ["부르는 순서를 화살표로 적은 코드 블록", block("", "page.tsx -> order.ts", "order.ts -> db.ts")],
      ["아래 화살표로 적은 의존 방향", block("", "app/orders/page.tsx", "↓", "features/order/index.ts", "↓", "shared/api/client.ts")],
      ...["▶", "►", "◀", "◄"].map((head): [string, string] => [
        `${head} 로 그린 의존 방향`,
        block("", `registry/index.ts ──${head} registry/feature.ts`, `http/server.ts ──${head} registry/index.ts`),
      ]),
      ...["──>", "━━>", "══>", "─▷", "◁─"].map((arrow): [string, string] => [
        `${arrow} 로 그린 의존 방향`,
        block("", `registry/index.ts ${arrow} registry/feature.ts`, `http/server.ts ${arrow} registry/index.ts`),
      ]),
      ...["▽", "△"].map((arrow): [string, string] => [`${arrow} 로 그린 의존 방향`, block("", "app/orders/page.tsx", arrow, "features/order/index.ts", arrow, "shared/api/client.ts")]),
      ["▲ 로 그린 의존 방향", block("", "app/orders/page.tsx", "▲", "features/order/index.ts", "▲", "shared/api/client.ts")],
      ["문장 끝의 괄호에 클래스가 있는 규칙", "- 결제 요청은 멱등 키로 한 번만 처리한다(PaymentService): 같은 키로 다시 오면 앞 결과를 준다."],
      ["짧은 문장 끝의 괄호에 클래스가 있는 규칙", "- 한 번만 처리한다(PaymentService): 같은 키면 앞 결과를 준다\n- 로그인은 필터에서 처리(JwtAuthFilter): 서비스는 보지 않는다"],
      [
        "조사나 조건으로 끝나는 말 뒤의 괄호에 클래스가 있는 규칙",
        "- 상품을(ProductService): 먼저 찾는다\n- API는(ApiClient): 한 번만 부른다\n- 토큰이 없으면(PaymentService): 거절한다\n- 중복 요청이면(PaymentService): 앞 결과를 준다",
      ],
      ["꾸미는 말이 든 글 뒤의 괄호에 클래스가 있는 규칙", "- 토큰 없는 요청(JwtAuthFilter): 거절한다\n- 권한 있는 사용자(AuthService): 통과시킨다\n- 조건에 맞는 주문(OrderService): 먼저 찾는다"],
      ["문장 속 괄호에 클래스가 있는 규칙", "- 인증(JwtAuthFilter)은 게이트웨이에서 끝낸다 - 서비스는 토큰을 다시 보지 않는다"],
      ["가지 없는 폴더 그림", block("", "src/", "  order/", "  pay/")],
    ],
  )
})

// spec 스킬의 references/project-docs.md 「검사」 가 verify 에 맡긴 모양이다. 여기서 막히기 시작하면 그 표의 행도 지운다
describe("찾지 못한다고 문서에 적은 모양", () => {
  const missedStructure: [string, string][] = [
    ["문장과 제목", "### OrderService.java\n\n`OrderService.java` 는 주문을 만든다."],
    ["콜론이 없는 목록", "- `order.ts`(주문)"],
    ["끝말이 없는 클래스와 함수의 목록", "주요 클래스다.\n\n- `Order`: 주문\n- `useOrder`: 주문 조회"],
    ["폴더 옆 칸의 파일과 설정 머리의 파일", `${table("폴더 | 보는 곳", "`src/order/` | `order.ts`")}\n\n${table("언어 | 설정", "TypeScript | tsconfig.json")}`],
    ["규칙 표의 파일과 규칙 칸의 파일", `${table("규칙 | 파일", "주문 처리 | `order.ts`")}\n\n${table("역할 | 규칙", "주문 처리 | `order.ts`")}`],
    ["위치를 적은 표의 클래스와 파일", table("기능 | 위치", "OrderService | `src/order/`", "결제 | `pay.ts`")],
    ["확장자 없이 그린 클래스", block("", "src/", "└── OrderService")],
    ["머리를 모두 값, 원본, 읽는 쪽으로 쓴 역할 표", table("값 | 원본 | 읽는 쪽", "주문 처리 | `order.ts` | 화면")],
    ["클래스 앞에 네 낱말짜리 이름을 적은 목록", "- 외부 결제 연동 클라이언트(PaymentClient): 결제한다"],
  ]
  for (const [name, extra] of missedStructure) test(`구조: ${name}`, () => assert.deepEqual(structureCodes(structure(extra)), []))

  const missedSchema: [string, string][] = [
    ["목록과 YAML", `- id: 번호\n- status: 상태\n\n${block("yaml", "order:", "  id:", "    type: string", "  status:", "    type: string")}`],
    ["이름과 설명", table("항목 | 뜻", "id | 번호", "created_at | 만든 시각")],
    ["한국어와 대문자 이름", table("항목 | 모양", "주문 번호 | bigint", "Status | varchar(20)")],
    ["흔한 낱말뿐인 타입", table("항목 | 모양", "price | number", "paidAt | date")],
  ]
  for (const [name, extra] of missedSchema) test(`스키마: ${name}`, () => assert.deepEqual(schemaCodes(schema(extra)), []))
})

describe("참조 링크로 쓴 스키마 목차", () => {
  const index = (cell: string, defs: string) => schema("", `${table("담는 것 | 정의", `주문 | ${cell}`)}\n\n${defs}`)

  test("인라인 링크처럼 받는다", () => {
    for (const cell of ["[Order][o]", "[o]", "[o][]", "[Order][ O ]"]) assert.deepEqual(schemaCodes(index(cell, "[o]: ../src/Order.java")), [], cell)
  })

  test("다른 절에 둔 정의와 목록으로 쓴 목차도 받는다", () => {
    assert.deepEqual(schemaCodes(`${schema("", "- 주문: [Order][o]")}\n## 링크\n\n[o]: ../src/Order.java\n`), [])
  })

  test("설명 문서를 가리키거나, 정의가 없거나, 백틱 안이거나, 쓰지 않은 정의면 막는다", () => {
    const bad: [string, string][] = [
      ["[Order][o]", "[o]: guide.md"],
      ["[Order][x]", "[o]: ../src/Order.java"],
      ["`[Order][o]`", "[o]: ../src/Order.java"],
      ["Order", "[o]: ../src/Order.java"],
    ]
    for (const [cell, defs] of bad) assert.deepEqual(schemaCodes(index(cell, defs)), ["FORM_DEFINITION"], cell)
    assert.deepEqual(schemaCodes(schema("", "[o]: ../src/Order.java")), ["FORM_DEFINITION"])
  })
})

describe("남은 절의 글자 수에서 빼는 경로", () => {
  const doc = (text: string) =>
    `${structure(`${text}\n\n${table("이름 | 역할", "`a.ts` | 가")}`, "옛 목록").replace("<!-- 문서 양식: code-architecture -->", "<!-- 문서 양식: code-architecture\n남은 절:\n- 옛 목록\n-->")}`
  const grown = (before: string, after: string) => {
    const path = "docs/code-architecture.md"
    return compareDoc(path, doc(after), { path, text: doc(before) }, isDir).violations.map((v) => v.message)
  }

  test("빗금으로 이은 칸 이름을 더하면 막는다", () => {
    for (const more of ["status/created_at/updated_at/", "status/created_at/updated_at", "주문/status/created_at/ 를 둔다"])
      assert.match(grown("설명.", `설명. ${more}`).join("\n"), /글자 수가 .* 늘었다/, more)
  })

  test("실제 경로가 길어지면 통과한다", () => {
    const moved: [string, string][] = [
      ["order.ts 를 본다", "src/order/order.ts 를 본다"],
      ["order.ts 를 본다", "src/deleted/order.ts 를 본다"],
      ["order 를 본다", "src/order 를 본다"],
      ["order 를 본다", "./src/order 를 본다"],
      ["order 를 본다", "../src/order 를 본다"],
      ["<이름>/ 에 둔다", "src/<이름>/ 에 둔다"],
      ["https://example.com/a 를 본다", "https://example.com/docs/a 를 본다"],
      ["com/shop/order/ 를 본다", "com/shop/commerce/order/ 를 본다"],
      ["$SKILL_DIR/a/ 를 본다", "$SKILL_DIR/scripts/a/ 를 본다"],
      ["~/order 를 본다", "~/features/order 를 본다"],
      ["/var/a/ 를 본다", "/var/lib/a/ 를 본다"],
    ]
    for (const [before, after] of moved) assert.deepEqual(grown(before, after), [], after)
  })

  test("문서가 기준으로 적은 폴더 아래의 경로도 뺀다", () => {
    DIRS.add("app/shop").add("app/shop/pay")
    assert.deepEqual(grown("`app/shop/` 기준이다. api 를 본다", "`app/shop/` 기준이다. pay/api 를 본다"), [])
  })
})

test("루트의 소문자 glossary.md 만 용어집으로 보고 옮길 자리를 알린다", () => {
  const text = "# 용어집\n\n**회차**:\n한 번의 실행.\n"
  const [found, ...rest] = compareDoc("glossary.md", text, { path: "glossary.md", text }, isDir).violations
  assert.equal(found?.code, "FORM_PLACE")
  assert.match(found.message, /docs\/glossary\.md 하나다/)
  assert.deepEqual(rest, [])
  assert.equal(kindByPath("skills/sql/glossary.md"), null)
  assert.equal(kindByPath("docs/glossary.md"), "glossary")
})
