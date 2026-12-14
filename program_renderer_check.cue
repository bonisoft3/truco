package truco

import pronto "github.com/bonisoft3/pronto"

build: checks: "renderer": {
	priority: 2
  browser: true
  srcs: ["shell/**", "tests/**"]
  cmds: ["\(pronto.#Harness.check); deno run \(pronto.#Harness.flags) --allow-all ($omnishell | path join test engine-confidence host-truco.ts) $env.APP_URL (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join renderer-evidence)"]
  note: "checks visible presentation, local acquisition and renderer adoption against the running app"
}
