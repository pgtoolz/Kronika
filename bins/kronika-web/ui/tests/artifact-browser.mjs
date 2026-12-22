import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"

export const HOUR_US = 3_600_000_000
export const HOUR = Date.UTC(2026, 7, 13, 5) * 1_000
export const AT = HOUR + 1_800_000_000
export const AUGUST_HOUR = Date.UTC(2026, 7, 10, 3) * 1_000
const DECEMBER_HOUR = Date.UTC(2026, 11, 31, 23) * 1_000
const JANUARY_HOUR = Date.UTC(2027, 0, 15, 9) * 1_000
const FEBRUARY_HOUR = Date.UTC(2027, 1, 1, 2) * 1_000
export const DST_EDT_HOUR = Date.UTC(2026, 10, 1, 5) * 1_000
export const DST_EST_HOUR = Date.UTC(2026, 10, 1, 6) * 1_000
export const AVAILABLE_HOURS = [AUGUST_HOUR, HOUR + HOUR_US, DECEMBER_HOUR, JANUARY_HOUR, FEBRUARY_HOUR]
export const SEGMENT = "7300"
export const ARTIFACT = process.env.KRONIKA_UI_ARTIFACT ?? new URL("../kronika-ui.html.gz", import.meta.url)
export const BEFORE_AT = AT - 5_000_000
export const AFTER_AT = AT + 7_000_000
export const EVENT_SCOPE_AT = AT + 900_000_000
export const EVENT_SCOPE_AFTER = EVENT_SCOPE_AT + 7_000_000
const QUARTER = HOUR + 900_000_000
export const QUARTER_PREVIOUS = QUARTER - 5_000_000
export const QUARTER_NEXT = QUARTER + 5_000_000
export const SESSION_COOKIE = `kronika_session=v1.2000000000.${"A".repeat(43)}`
export const SLOW_PATTERN = 'SELECT "bulkoperations_bulktask"."id" FROM "bulkoperations_bulktask" WHERE "bulkoperations_bulktask"."status" = ? AND "bulkoperations_bulktask"."tenant_partition_with_a_deliberately_long_identifier" = ?'
export const SLOW_DETAIL_REF = "evt_01K3K7NE2W4VQ9HAG6YCTB8RFS"
export const SLOW_STORED_TEXT = `${SLOW_PATTERN} /* exact representative occurrence */`

export const ZONE_VALUE = `document.querySelector('[data-testid="timezone-select"]')?.getAttribute("data-value")`
export const ZONE_LABEL = `document.querySelector('[data-testid="timezone-value"]')?.textContent`

export async function switchZone(cdp, zone) {
  await cdp.evaluate(`document.querySelector('[data-testid="timezone-select"]').click()`)
  await cdp.waitFor(`document.querySelector('[data-testid="timezone-option-${zone}"]') !== null`, `the ${zone} timezone option`)
  await cdp.evaluate(`document.querySelector('[data-testid="timezone-option-${zone}"]').click()`)
}

export async function clickCenter(cdp, selector) {
  const point = await cdp.evaluate(`(() => {
    const bounds = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }
  })()`)
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point })
  await cdp.send("Input.dispatchMouseEvent", { button: "left", buttons: 1, clickCount: 1, type: "mousePressed", ...point })
  await cdp.send("Input.dispatchMouseEvent", { button: "left", buttons: 0, clickCount: 1, type: "mouseReleased", ...point })
}

export async function controlKey(cdp, key, code, windowsVirtualKeyCode) {
  const modifier = process.platform === "darwin"
    ? { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 }
    : { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 }
  const modifiers = process.platform === "darwin" ? 4 : 2
  // Headless macOS needs the native editor command as well as the shortcut.
  const command = process.platform === "darwin" ? { a: "selectAll", c: "copy", v: "paste" }[key] : undefined
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...modifier })
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers, windowsVirtualKeyCode, commands: command === undefined ? [] : [command] })
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode })
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...modifier })
}

export async function pasteClipboard(cdp) {
  const selector = '[data-testid="clipboard-paste-target"]'
  await cdp.evaluate(`(() => {
    const target = document.createElement("textarea")
    target.dataset.testid = "clipboard-paste-target"
    target.setAttribute("aria-label", "clipboard verification target")
    target.style.cssText = "position:fixed;bottom:0;left:0;opacity:0;pointer-events:none"
    document.querySelector('[data-testid="mcp-panel"]').append(target)
    target.focus({ preventScroll: true })
  })()`)
  await controlKey(cdp, "v", "KeyV", 86)
  await cdp.waitFor(`document.querySelector(${JSON.stringify(selector)}).value !== ""`, "the system clipboard paste")
  return cdp.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)})
    const value = target.value
    target.remove()
    return value
  })()`)
}

export function answerInstanceLabel(response) {
  response.writeHead(200, { "Content-Type": "application/json" })
  response.end(JSON.stringify({ record: "instance_label", database: "artifact_db" }))
}

export function ndjson(response, records) {
  response.writeHead(200, {
    "Cache-Control": "no-store",
    "Content-Type": "application/x-ndjson; charset=utf-8",
  })
  response.end(records.map((record) => JSON.stringify(record)).join("\n") + (records.length === 0 ? "" : "\n"))
}

export function brokenNdjson(response) {
  response.writeHead(200, {
    "Cache-Control": "no-store",
    "Content-Type": "application/x-ndjson; charset=utf-8",
  })
  response.end("{")
}

export function requestRecord(request, url) {
  return {
    authorization: request.headers.authorization ?? null,
    cookie: request.headers.cookie ?? null,
    marker: request.headers["x-kronika-ui"] ?? null,
    method: request.method ?? "GET",
    path: url.pathname,
    query: url.search,
  }
}

export function answerSession(request, response, state) {
  const headers = { "Cache-Control": "no-store" }
  if (request.method === "GET") {
    response.writeHead(browserIsAuthenticated(request, state) ? 204 : 401, headers)
    response.end()
    return
  }
  if (request.method === "POST") {
    if (request.headers.authorization !== "Basic YXJ0aWZhY3Q6d2lyZQ==") {
      response.writeHead(401, headers)
      response.end()
      return
    }
    state.valid = true
    response.writeHead(204, {
      ...headers,
      "Set-Cookie": `${SESSION_COOKIE}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
    })
    response.end()
    return
  }
  if (request.method === "DELETE") {
    state.valid = false
    response.writeHead(204, {
      ...headers,
      "Set-Cookie": "kronika_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0",
    })
    response.end()
    return
  }
  response.writeHead(405, { ...headers, Allow: "GET, POST, DELETE" })
  response.end()
}

export function browserIsAuthenticated(request, state) {
  return state.valid
    && request.headers.cookie?.split(";").map((value) => value.trim()).includes(SESSION_COOKIE) === true
    && request.headers["x-kronika-ui"] === "1"
}

export function unauthorized(response) {
  response.writeHead(401, { "Cache-Control": "no-store", "Content-Type": "application/json" })
  response.end('{"error":"unauthorized"}')
}

export function trackPage(socket, origin, result) {
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data)
    if (message.method === "Runtime.exceptionThrown") {
      result.errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
    }
    if (message.method === "Runtime.consoleAPICalled" && ["assert", "error"].includes(message.params.type)) {
      result.errors.push(message.params.args.map((argument) => argument.value ?? argument.description ?? "").join(" "))
    }
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
      if (!expectedUnauthorizedLog(message.params.entry.text)) result.errors.push(message.params.entry.text)
    }
    if (message.method === "Network.loadingFailed"
      && message.params.canceled !== true
      && message.params.errorText !== "net::ERR_ABORTED") {
      result.errors.push(message.params.errorText)
    }
    if (message.method === "Network.responseReceived") {
      const response = message.params.response
      const url = new URL(response.url)
      result.responses.push({
        challenge: response.headers["www-authenticate"] ?? response.headers["WWW-Authenticate"] ?? null,
        path: url.pathname,
        status: response.status,
      })
      if (response.status >= 400) {
        const expected = response.status === 401 && url.origin === origin
          && (url.pathname === "/auth/session" || url.pathname.startsWith("/api/"))
        if (!expected) result.errors.push(`${response.status}:${response.url}`)
      }
    }
    if (message.method === "Network.requestWillBeSent") {
      const requested = message.params.request.url
      if (/^https?:/.test(requested) && new URL(requested).origin !== origin) result.external.push(requested)
    }
  })
}

export function enablePage(cdp) {
  return Promise.all([
    cdp.send("Page.enable"),
    cdp.send("Runtime.enable"),
    cdp.send("Network.enable"),
    cdp.send("Log.enable"),
  ])
}

export async function submitLogin(cdp) {
  await cdp.evaluate(`(() => {
    const set = (name, value) => {
      const input = document.querySelector('[name="' + name + '"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }
    set("username", "artifact")
    set("password", "wire")
    document.querySelector("form").requestSubmit()
  })()`)
}

export function assertBootstrapBeforeApi(requests, restored) {
  const bootstrap = requests.findIndex(({ method, path }) => method === "GET" && path === "/auth/session")
  const firstApi = requests.findIndex(({ path }) => path.startsWith("/api/"))
  assert.ok(bootstrap >= 0, JSON.stringify(requests, null, 2))
  if (!restored) {
    assert.equal(firstApi, -1, JSON.stringify(requests, null, 2))
    return
  }
  assert.ok(firstApi > bootstrap, JSON.stringify(requests, null, 2))
  assert.equal(requests.slice(0, bootstrap).some(({ path }) => path.startsWith("/api/")), false)
  assert.equal(requests.some(({ method, path }) => method === "POST" && path === "/auth/session"), false)
}

export function expectedUnauthorizedLog(message) {
  return /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/.test(message)
}

export async function waitForRequests(predicate) {
  const started = Date.now()
  while (Date.now() - started < 5_000) {
    if (predicate()) return
    await delay(20)
  }
  throw new Error("timed out waiting for request")
}

export function launchBrowser(profile, arguments_ = []) {
  const executable = browserExecutable()
  const browser = spawn(executable, [
    "--headless",
    // Headless Chromium without input devices reports `pointer: none` and
    // `hover: none`, which the interface reads as a coarse pointer. Start from
    // desktop semantics; touch emulation still switches to coarse where a test asks.
    "--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-gpu",
    "--metrics-recording-only",
    "--no-first-run",
    "--no-sandbox",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    ...arguments_,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] })
  browser.diagnostics = ""
  browser.stderr.setEncoding("utf8")
  browser.stderr.on("data", (chunk) => { browser.diagnostics = `${browser.diagnostics}${chunk}`.slice(-12_000) })
  return browser
}

function browserExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    "chromium-browser",
    "chromium",
    "google-chrome-stable",
    "google-chrome",
  ].filter((candidate) => candidate !== undefined && candidate !== "")
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["--version"], { stdio: "ignore" })
    if (result.status === 0) return candidate
  }
  throw new Error(`no Chromium executable found (tried ${candidates.join(", ")})`)
}

export async function browserDebugPort(profile, browser) {
  const activePort = join(profile, "DevToolsActivePort")
  const started = Date.now()
  while (Date.now() - started < 10_000) {
    if (browser.exitCode !== null) throw new Error(`Chromium exited before startup:\n${browser.diagnostics}`)
    try {
      const [port] = (await readFile(activePort, "utf8")).split("\n")
      if (/^\d+$/.test(port ?? "")) return port
    } catch (reason) {
      if (reason?.code !== "ENOENT") throw reason
    }
    await delay(40)
  }
  throw new Error(`timed out starting Chromium:\n${browser.diagnostics}`)
}

export async function pageSocket(port, targetId) {
  const started = Date.now()
  while (Date.now() - started < 5_000) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json())
      const target = targets.find((candidate) => (
        candidate.type === "page" && (targetId === undefined || candidate.id === targetId)
      ))
      if (target !== undefined) {
        const socket = new WebSocket(target.webSocketDebuggerUrl)
        await new Promise((resolve, reject) => {
          socket.addEventListener("open", resolve, { once: true })
          socket.addEventListener("error", reject, { once: true })
        })
        return socket
      }
    } catch {}
    await delay(40)
  }
  throw new Error("Chromium did not expose a page target")
}

export function cdpSession(socket) {
  let sequence = 0
  const pending = new Map()
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data)
    if (message.id === undefined) return
    const request = pending.get(message.id)
    if (request === undefined) return
    pending.delete(message.id)
    if (message.error === undefined) request.resolve(message.result)
    else request.reject(new Error(`${request.method}: ${message.error.message}`))
  })
  const send = (method, params = {}) => {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      pending.set(id, { method, reject, resolve })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  const evaluate = async (expression) => {
    const response = await send("Runtime.evaluate", {
      awaitPromise: true,
      expression,
      returnByValue: true,
      userGesture: true,
    })
    if (response.exceptionDetails !== undefined) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    }
    return response.result.value
  }
  const waitFor = async (expression, description, timeout = 10_000) => {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      if (await evaluate(expression)) return
      await delay(40)
    }
    throw new Error(`timed out waiting for ${description}`)
  }
  return { evaluate, send, waitFor }
}

export async function stopBrowser(browser) {
  if (browser.exitCode !== null) return
  browser.kill("SIGTERM")
  await Promise.race([
    new Promise((resolve) => browser.once("exit", resolve)),
    delay(2_000).then(() => { if (browser.exitCode === null) browser.kill("SIGKILL") }),
  ])
}

export async function removeBrowserProfile(profile) {
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
