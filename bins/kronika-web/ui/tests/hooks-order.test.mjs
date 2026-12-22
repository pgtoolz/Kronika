import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import test from "node:test"

// React error #300 ("Rendered fewer hooks than expected") fires when a hook sits
// after a top-level early return: the early return skips the hook, so the hook
// count differs between renders. Scan every component body: after the first
// top-level return there must be no hook call.
const srcDir = fileURLToPath(new URL("../src/", import.meta.url))

const COMPONENT = /^(export )?function [A-Z][A-Za-z]*\(/
const BODY_START = /^(?:\)?\s*\{|\}\)\s*\{)\s*$/
const DIRECT_RETURN = /^  return\b/
const IF_OPEN = /^  if \(.*\) \{$/
const IF_CLOSE = /^  \}$/
const NESTED_RETURN = /^    return\b/
const HOOK = /^  const [^=]+ = use[A-Z]\w*\(/

function braceDelta(line) {
  let delta = 0
  for (const ch of line) {
    if (ch === "{") delta += 1
    else if (ch === "}") delta -= 1
  }
  return delta
}

test("no component calls a hook after its first top-level return", async () => {
  const names = (await readdir(srcDir)).filter((name) => name.endsWith(".tsx")).sort()
  const violations = []
  for (const name of names) {
    const lines = (await readFile(`${srcDir}/${name}`, "utf8")).split("\n")
    for (let start = 0; start < lines.length; start += 1) {
      if (!COMPONENT.test(lines[start])) continue
      // Component end: brace-balance from the signature; the first line that is
      // exactly `}` at depth 0 closes the component body.
      let depth = 0
      let end = -1
      for (let j = start; j < lines.length; j += 1) {
        depth += braceDelta(lines[j])
        if (lines[j].trim() === "}" && depth === 0) {
          end = j
          break
        }
      }
      if (end === -1) continue
      // Body start: the signature line that ends the parameter list.
      let bodyStart = start
      for (let j = start + 1; j < end; j += 1) {
        if (BODY_START.test(lines[j])) {
          bodyStart = j
          break
        }
      }
      // First top-level return point: a 2-space return, or an if-block whose body
      // holds a 4-space return.
      let returnAt = -1
      for (let j = bodyStart; j < end; j += 1) {
        if (DIRECT_RETURN.test(lines[j])) {
          returnAt = j
          break
        }
        if (IF_OPEN.test(lines[j])) {
          for (let k = j + 1; k < end; k += 1) {
            if (IF_CLOSE.test(lines[k])) break
            if (NESTED_RETURN.test(lines[k])) {
              returnAt = j
              break
            }
          }
          if (returnAt !== -1) break
        }
      }
      if (returnAt === -1) continue
      // No hook may follow the first top-level return.
      for (let j = returnAt + 1; j < end; j += 1) {
        if (HOOK.test(lines[j])) violations.push(`${name}:${j + 1}`)
      }
    }
  }
  assert.deepEqual(violations, [])
})
