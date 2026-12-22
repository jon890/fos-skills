import { readGateActivity } from "../../../skills/orch/scripts/lib/queue/gate-activity.ts"

process.stdout.write(JSON.stringify(readGateActivity(process.argv[2] || ".")) + "\n")
