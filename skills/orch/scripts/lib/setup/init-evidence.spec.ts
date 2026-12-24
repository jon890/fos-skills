// orch init 이 워크플로에서 읽는 job 이름과 명령 후보(lib/setup/init-evidence.ts 의 readWorkflow)를 글로만 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { readWorkflow } from "./init-evidence.ts"

const read = (...lines: string[]) => {
  const { flow, runs } = readWorkflow(".github/workflows/ci.yml", lines.join("\n"))
  return { jobs: flow.jobs, runs }
}

test("주석, 값의 따옴표, defaults.run 의 설정은 명령 후보가 아니다", () => {
  assert.deepEqual(
    read(
      "jobs:",
      "  unit:",
      "    defaults:",
      "      run:",
      "        working-directory: build",
      "    steps:",
      "      - run: |",
      "          # build once, then reuse",
      "          ./scripts/ci.sh",
      '      - run: "npm test"',
      "      - run: 'npm run ''build'''",
      '      - run: "npm test -- \\"a b\\""',
      "      - run: npm run lint",
    ).runs,
    ["./scripts/ci.sh", "npm test", "npm run 'build'", 'npm test -- "a b"', "npm run lint"],
  )
})

test("주석으로 막은 job 뒤의 job 과 들여쓰기가 네 칸인 워크플로의 job 도 읽는다", () => {
  assert.deepEqual(
    read(
      "jobs:",
      "  unit:",
      "    steps:",
      "      - run: npm test",
      "#  lint:",
      "#    steps: []",
      "  e2e:",
      "    name: 'E2E tests'",
      "    steps:",
      "      - name: 준비",
      "        run: npm run e2e",
      "on: push",
      "  other:",
    ),
    {
      jobs: ["unit", "E2E tests"],
      runs: ["npm test", "npm run e2e"],
    },
  )
  assert.deepEqual(read("jobs:", "    # 설명", "    unit:", "        name: Unit", "        steps:", "            - run: npm test", "    e2e:", "        steps: []"), {
    jobs: ["Unit", "e2e"],
    runs: ["npm test"],
  })
})

test("run: 다음 줄에 적은 명령은 읽고, 줄 끝의 주석과 앵커는 이름과 명령에서 뺀다", () => {
  assert.deepEqual(
    read(
      "jobs: # 검사",
      "  a: # 첫 job",
      '    name: "Unit tests" # 필수',
      "    steps:",
      "      - run:",
      "          npm test",
      '      - run: "npm run lint" # 표기',
      "      - run: npm run build # 빌드",
      "      - run: | # 여러 줄",
      "          npm run check",
      "      - run: 'grep \"#\" docs # 그대로'",
      "  b: &b",
      "    steps: []",
      "  c:",
      "    name: C#1",
    ),
    { jobs: ["Unit tests", "b", "C#1"], runs: ["npm test", "npm run lint", "npm run build", "npm run check", 'grep "#" docs # 그대로'] },
  )
})
