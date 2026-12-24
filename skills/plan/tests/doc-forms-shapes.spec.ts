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

const DIRS = new Set(["src", "app", "src/order"])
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
      ["머리를 바꿨지만 칸이 이름과 타입이다", table("항목 | 값 | 뜻", "`id` | `bigint` | 번호", "`status` | `varchar(20) NOT NULL` | 상태")],
      ["타입을 유니온과 배열로 적었다", table("항목 | 모양", "name | `string \\| null`", "tags | `string[]`")],
      ["타입이 앞 칸에 있다", table("형태 | 대상", "UUID | id", "Long | userId")],
      ["타입을 한국어로 적었다", table("항목 | 값", "name | 문자열", "count | 정수")],
      ["타입 자리에 제약만 적었다", table("항목 | 조건", "id | PK", "email | NOT NULL, UNIQUE")],
      ["이름을 한국어로 적었다", table("이름 | 타입", "주문 번호 | bigint")],
      ["이름과 필수 여부만 적었다", table("이름 | 필수 | 뜻", "id | O | 번호", "memo | X | 메모")],
      ["한 칸에 이름과 타입의 짝을 늘어놓았다", table("표 | 담는 값", "orders | id bigint, status varchar(20)", "users | `id: uuid`, `name: string`")],
      ["짝을 괄호와 줄바꿈으로 적었다", table("표 | 담는 값", "orders | id(bigint)<br>status(varchar(20))")],
      ["표 이름을 정의로 링크하고 칸을 적었다", table("표 | 칸과 타입", "[orders](../src/Order.java) | id bigint")],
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
    ],
  )
})

describe("스키마 문서의 코드 블록", () => {
  cases(
    (extra) => schemaCodes(schema(extra)),
    "FORM_FIELD",
    [
      ["zod 객체", block("ts", "export const Order = z.object({", "  id: z.string(),", "})")],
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
    ],
  )

  test("통과한다: 이름 규칙 표의 예시", () => {
    const naming = structure(table("종류 | 예", "서비스 | `OrderService.java`") + "\n\n" + table("예 | 규칙", "OrderService | 업무 규칙은 Service 로 끝난다"), "이름 규칙의 예")
    assert.deepEqual(structureCodes(naming), [])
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
      ["링크로 적은 파일 목록", "- [order.ts](../src/order.ts): 주문"],
      ["가지 없이 파일을 늘어놓은 코드 블록", block("", "OrderService.java   주문", "PayService.java     결제")],
      ["폴더 경로와 함께 늘어놓은 코드 블록", block("text", "src/order/order.ts", "src/pay/pay.ts  # 결제")],
      ["언어를 적은 폴더 그림", block("bash", "src", "├── order.ts", "└── pay.ts")],
    ],
    [
      ["폴더 목록", "- `src/order/`: 주문\n- src/pay: 결제"],
      ["옮기면 안 되는 파일과 이유", "옮기면 안 되는 자리다.\n\n- `src/main.ts`, `src/worker.ts`: 배포 설정이 이 경로로 찾는다"],
      ["항목에 적은 옮기지 않는 이유", "- `src/main.ts`: 실행기가 경로로 찾으므로 옮기지 않는다"],
      ["파일을 다룬 규칙 문장", "- `src/main.ts` 는 조립만 한다.\n- **의존**: `package.json` 에 정확한 버전으로 둔다"],
      ["설명 문서로 가는 목록", "- [data-schema.md](data-schema.md): 저장 형식\n- `docs/flow.md`: 흐름"],
      ["계층 목록", "- Controller: 입력을 검증한다\n- GitHub: 배포를 맡는다"],
      ["명령을 적은 코드 블록", block("", "node scripts/build.ts", "node scripts/test.ts")],
      ["경로 하나를 보인 코드 블록", block("", "src/main/java/shop/order/OrderService.java")],
      ["부르는 순서를 화살표로 적은 코드 블록", block("", "page.tsx -> order.ts", "order.ts -> db.ts")],
      ["가지 없는 폴더 그림", block("", "src/", "  order/", "  pay/")],
    ],
  )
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
