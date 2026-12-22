import assert from "node:assert/strict"
import { delay } from "./artifact-browser.mjs"

export async function hoverContractChart(cdp, testId) {
  await cdp.evaluate(`(() => {
    const plot = document.querySelector('[data-testid="${testId}"] .u-over')
    const bounds = plot.getBoundingClientRect()
    const clientX = bounds.right - 1
    const clientY = bounds.top + bounds.height / 2
    plot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX, clientY }))
    plot.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY }))
  })()`)
  await cdp.waitFor(`document.querySelector('[data-testid="${testId}"] .chart-tooltip') !== null`, `${testId} tooltip`)
}

export function viewportTableGeometry() {
  return `(() => {
    const layout = document.querySelector('[data-testid="pg-entity-layout"]')
    const scroll = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll')
    const visible = [...document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row')].find((row) => {
      const bounds = row.getBoundingClientRect()
      const viewport = scroll.getBoundingClientRect()
      return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
    })
    const rect = (node) => { const bounds = node.getBoundingClientRect(); return { bottom: bounds.bottom, height: bounds.height, left: bounds.left, right: bounds.right, top: bounds.top, width: bounds.width } }
    const style = getComputedStyle(scroll)
    return {
      document: { clientHeight: document.documentElement.clientHeight, scrollHeight: document.documentElement.scrollHeight },
      layout: rect(layout),
      table: { ...rect(scroll), clientHeight: scroll.clientHeight, clientWidth: scroll.clientWidth, overflowY: style.overflowY, railHeight: scroll.offsetHeight - scroll.clientHeight, scrollAxis: scroll.dataset.scrollAxis, scrollHeight: scroll.scrollHeight, scrollLeft: scroll.scrollLeft, scrollTop: scroll.scrollTop, scrollWidth: scroll.scrollWidth, vertical: scroll.scrollHeight > scroll.clientHeight + 1 },
      visiblePid: visible?.querySelector('[role="cell"]')?.textContent.trim() ?? null,
    }
  })()`
}

export function viewportDockGeometry() {
  return `(() => {
    const base = ${viewportTableGeometry()}
    const dock = document.querySelector('[data-testid="inspector"]')
    const body = dock.querySelector('.inspector-body')
    const header = dock.querySelector('.inspector-head')
    const close = dock.querySelector('.inspector-close')
    const chart = body.querySelector('.uplot-figure')
    const zero = { bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0 }
    const detailRows = body.querySelectorAll('[data-testid="pg-detail"] dl > div')
    const lastDetail = detailRows[detailRows.length - 1]
    const rect = (node) => { const bounds = node.getBoundingClientRect(); return { bottom: bounds.bottom, height: bounds.height, left: bounds.left, right: bounds.right, top: bounds.top, width: bounds.width } }
    return {
      ...base,
      body: { ...rect(body), clientHeight: body.clientHeight, scrollHeight: body.scrollHeight, scrollTop: body.scrollTop },
      chart: chart === null ? zero : rect(chart),
      close: rect(close),
      dock: rect(dock),
      header: rect(header),
      lastDetail: rect(lastDetail),
      selectedPid: document.querySelector('[data-testid="pg-activity-table"] .entity-row[aria-selected="true"] [role="cell"]')?.textContent.trim() ?? null,
    }
  })()`
}

export function sparsePostgresGeometry() {
  return `(() => {
    const activity = document.querySelector('[data-testid="pg-entity-layout"]')
    const activityScroll = activity.querySelector('.entity-scroll')
    const workspace = document.querySelector('.workspace')
    const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
    const measured = (root, scroll) => {
      const scrollBox = rect(scroll)
      const style = getComputedStyle(scroll)
      const rows = [...root.querySelectorAll('.entity-row')].map(rect)
      return {
        ...rect(root),
        allRowsFit: rows.every((row) => row.top >= scrollBox.top - .5 && row.bottom <= scrollBox.top + scroll.clientHeight + .5),
        clientHeight: scroll.clientHeight,
        contentSized: root.dataset.contentSized === 'true',
        horizontal: scroll.scrollWidth > scroll.clientWidth,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        rows,
        scrollBox,
        scrollAxis: scroll.dataset.scrollAxis,
        scrollHeight: scrollBox.height,
        scrollContentHeight: scroll.scrollHeight,
        scrollTop: scroll.scrollTop,
        vertical: /(auto|scroll)/.test(style.overflowY) && scroll.scrollHeight > scroll.clientHeight + 1,
      }
    }
    const activityRect = measured(activity, activityScroll)
    return {
      activity: activityRect,
      workspace: rect(workspace),
    }
  })()`
}

export function sparsePostgresSeamGeometry() {
  return `(() => {
    const table = document.querySelector('[data-testid="pg-activity-table"]')
    const scroll = table.querySelector('.entity-scroll')
    const header = table.querySelector('.entity-head [role="columnheader"]:last-child')
    const cell = table.querySelector('.entity-row [role="cell"]:last-child')
    const splitter = document.querySelector('.inspector-splitter')
    const trigger = document.querySelector('.timeline-open-chart')
    const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
    const scrollRect = rect(scroll)
    const splitterRect = rect(splitter)
    const clientRight = scrollRect.left + scroll.clientLeft + scroll.clientWidth
    const style = getComputedStyle(scroll)
    const rows = [...table.querySelectorAll('.entity-row')].map(rect)
    return {
      allRowsFit: rows.every((row) => row.top >= scrollRect.top - .5 && row.bottom <= scrollRect.top + scroll.clientHeight + .5),
      axis: scroll.dataset.scrollAxis,
      cellEndGap: clientRight - rect(cell).right,
      chartToSplitter: splitterRect.left - rect(trigger).right,
      clientHeight: scroll.clientHeight,
      clientRight,
      headerEndGap: clientRight - rect(header).right,
      horizontal: scroll.scrollWidth > scroll.clientWidth + 1,
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      panel: new URL(location.href).searchParams.get('panel'),
      scroll: scrollRect,
      scrollHeight: scroll.scrollHeight,
      scrollLeft: scroll.scrollLeft,
      scrollWidth: scroll.scrollWidth,
      seamGap: splitterRect.left - scrollRect.right,
      splitter: splitterRect,
      vertical: /(auto|scroll)/.test(style.overflowY) && scroll.scrollHeight > scroll.clientHeight + 1,
    }
  })()`
}

export function expansionGeometryExpression() {
  return `(() => {
    const chips = [...document.querySelectorAll('[data-testid="event-entry-facts"] > span')].map((chip) => {
      const [label, output] = chip.children
      const labelBox = label.getBoundingClientRect()
      const valueBox = output.getBoundingClientRect()
      return {
        gap: Math.round(valueBox.left - labelBox.right),
        height: Math.round(chip.getBoundingClientRect().height),
        label: label.textContent.trim(),
        sameRow: Math.abs(valueBox.top - labelBox.top) <= 4,
        text: output.textContent.trim(),
      }
    })
    return {
      chips,
      clientWidth: document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
      rawRows: document.querySelectorAll('[data-testid="event-raw-row"]').length,
      scrollWidth: document.documentElement.scrollWidth,
      text: document.querySelector('[data-testid="events-console"]')?.textContent ?? "",
    }
  })()`
}

export function previewHeight(width) {
  return width <= 520 ? 67 : 124
}

export async function settleLayout(cdp) {
  await cdp.evaluate("document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
}

export async function assertCompactTimelineContained(cdp, followingSelector, label) {
  for (const width of [800, 1280]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
    await cdp.waitFor(`document.querySelector('.workspace > .timeline-preview [data-testid="hour-timeline"] .u-over') !== null`, `${label} ${width}px loaded preview plot`, 15_000)
    let geometry = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await settleLayout(cdp)
      const pointer = await cdp.evaluate(`(() => {
        const plot = document.querySelector('.workspace > .timeline-preview [data-testid="hour-timeline"] .u-over').getBoundingClientRect()
        return { x: plot.right - 1, y: plot.top + plot.height / 2 }
      })()`)
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...pointer })
      await delay(50)
      geometry = await cdp.evaluate(`(() => {
        const bounds = (node) => { const rect = node.getBoundingClientRect(); return { bottom: rect.bottom, left: rect.left, right: rect.right, top: rect.top } }
        const figure = document.querySelector('.workspace > .timeline-preview [data-testid="hour-timeline"]')
        const shell = figure.closest('.timeline-shell')
        const plot = figure.querySelector('.u-over')
        const cursor = figure.querySelector('.u-cursor-x')
        return {
          axes: [...figure.querySelectorAll('.u-axis')].map(bounds),
          cursor: cursor === null ? null : bounds(cursor),
          figure: { ...bounds(figure), height: figure.getBoundingClientRect().height },
          following: bounds(document.querySelector(${JSON.stringify(followingSelector)})),
          plot: bounds(plot),
          rightReserve: figure.getBoundingClientRect().right - plot.getBoundingClientRect().right,
          shell: bounds(shell),
        }
      })()`)
      if (geometry.cursor === null) break
    }
    assert.ok(geometry.figure.height >= 92 && geometry.figure.top >= geometry.shell.top - 1 && geometry.figure.bottom <= geometry.shell.bottom + 1, `${label} ${width}px responsive figure containment: ${JSON.stringify(geometry)}`)
    for (const axis of geometry.axes) {
      assert.ok(axis.left >= geometry.figure.left - 1 && axis.right <= geometry.figure.right + 1
        && axis.top >= geometry.figure.top - 1 && axis.bottom <= geometry.figure.bottom + 1,
      `${label} ${width}px axis containment: ${JSON.stringify(geometry)}`)
    }
    assert.equal(geometry.cursor, null, `${label} ${width}px shared native cursor suppressed: ${JSON.stringify(geometry)}`)
    assert.ok(geometry.rightReserve >= 28, `${label} ${width}px final-label reserve: ${JSON.stringify(geometry)}`)
    assert.ok(geometry.following.top >= geometry.shell.bottom - 1, `${label} ${width}px following-region overlap: ${JSON.stringify(geometry)}`)
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
    await delay(20)
  }
}

export async function assertDetailRowsDoNotOverlap(cdp, label) {
  for (const locale of ["ru", "en"]) {
    await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, `${label} ${locale} locale`)
    for (const width of [360, 800, 1280]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
      await settleLayout(cdp)
      const geometry = await cdp.evaluate(`(() => {
        const detail = document.querySelector('[data-testid="pg-detail"]')
        const box = detail.getBoundingClientRect()
        const rows = [...detail.querySelectorAll('dl > .detail-row')].map((row) => {
          const term = row.querySelector('dt').getBoundingClientRect()
          const value = row.querySelector('dd').getBoundingClientRect()
          const horizontal = Math.min(term.right, value.right) - Math.max(term.left, value.left)
          const vertical = Math.min(term.bottom, value.bottom) - Math.max(term.top, value.top)
          return { horizontal, term: { left: term.left, right: term.right }, value: { left: value.left, right: value.right }, vertical }
        })
        return { detail: { left: box.left, right: box.right }, rows, scroll: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }
      })()`)
      assert.ok(geometry.rows.length > 0, `${label} ${locale} ${width}px rows`)
      assert.equal(geometry.rows.some(({ horizontal, vertical }) => horizontal > 0.5 && vertical > 0.5), false,
        `${label} ${locale} ${width}px overlap: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.rows.every(({ term, value }) => term.left >= geometry.detail.left - 1 && term.right <= geometry.detail.right + 1
        && value.left >= geometry.detail.left - 1 && value.right <= geometry.detail.right + 1),
      `${label} ${locale} ${width}px containment: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.scroll <= geometry.viewport, `${label} ${locale} ${width}px document overflow: ${JSON.stringify(geometry)}`)
    }
  }
}

export async function assertSearchControlContained(cdp, label, selector = '[data-testid="events-console"] [data-search-surface="events"]') {
  for (const locale of ["ru", "en"]) {
    await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, `${label} ${locale} locale`)
    for (const width of [360, 800, 1280]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
      await settleLayout(cdp)
      const closed = await cdp.evaluate(`(() => {
        const root = document.querySelector(${JSON.stringify(selector)})
        const parts = [root.querySelector('form'), root.querySelector('input'), root.querySelector('[aria-label="' + (${JSON.stringify(locale)} === 'ru' ? 'Применить поиск' : 'Apply search') + '"]'), root.querySelector('[aria-expanded]')]
        return {
          bounds: parts.map((part) => { const box = part.getBoundingClientRect(); return { left: box.left, right: box.right } }),
          scroll: document.documentElement.scrollWidth,
          viewport: document.documentElement.clientWidth,
        }
      })()`)
      assert.ok(closed.bounds.every(({ left, right }) => left >= -1 && right <= closed.viewport + 1)
        && closed.scroll <= closed.viewport, `${label} ${locale} ${width}px control: ${JSON.stringify(closed)}`)
      await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).querySelector('[aria-expanded]').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="search-help"] [role="dialog"]') !== null`, `${label} ${locale} ${width}px help`)
      const opened = await cdp.evaluate(`(() => {
        const dialog = document.querySelector('[data-testid="search-help"] [role="dialog"]')
        const box = dialog.getBoundingClientRect()
        return { active: dialog.contains(document.activeElement), bottom: box.bottom, left: box.left, right: box.right, top: box.top, viewportHeight: innerHeight, viewportWidth: innerWidth }
      })()`)
      assert.ok(opened.active && opened.left >= -1 && opened.right <= opened.viewportWidth + 1
        && opened.top >= -1 && opened.bottom <= opened.viewportHeight + 1,
      `${label} ${locale} ${width}px help containment: ${JSON.stringify(opened)}`)
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
      await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') === null`, `${label} ${locale} ${width}px help close`)
    }
  }
}

async function assertSearchChipHierarchy(cdp, label) {
  const geometry = await cdp.evaluate(`(() => {
    const root = document.querySelector('[data-testid="search-chips"]')
    const predicates = [...root.querySelectorAll('[data-search-predicate]')]
    const syntax = [...root.querySelectorAll('[data-search-syntax]')]
    const bounds = (node) => {
      const rect = node.getBoundingClientRect()
      return { bottom: rect.bottom, height: rect.height, top: rect.top }
    }
    const predicateStyle = getComputedStyle(predicates[0])
    const syntaxStyles = syntax.map((token) => getComputedStyle(token))
    const children = [...root.children]
    const lineCenters = []
    for (const child of children) {
      const rect = child.getBoundingClientRect()
      const center = rect.top + rect.height / 2
      if (!lineCenters.some((candidate) => Math.abs(candidate - center) <= 1)) lineCenters.push(center)
    }
    const predicateHeight = predicates[0].getBoundingClientRect().height
    const rowGap = Number.parseFloat(getComputedStyle(root).rowGap)
    return {
      allChildrenAreElements: [...root.childNodes].every((node) => node.nodeType === Node.ELEMENT_NODE),
      childHeights: children.map((child) => child.getBoundingClientRect().height),
      lineCount: lineCenters.length,
      predicate: {
        color: predicateStyle.color,
        fontSize: Number.parseFloat(predicateStyle.fontSize),
        height: predicateHeight,
      },
      rootHeight: root.getBoundingClientRect().height,
      rowGap,
      syntax: syntax.map((token, index) => ({
        background: syntaxStyles[index].backgroundColor,
        border: [syntaxStyles[index].borderTopWidth, syntaxStyles[index].borderRightWidth, syntaxStyles[index].borderBottomWidth, syntaxStyles[index].borderLeftWidth],
        color: syntaxStyles[index].color,
        fontSize: Number.parseFloat(syntaxStyles[index].fontSize),
        geometry: bounds(token),
        kind: token.getAttribute("data-search-syntax"),
        text: token.textContent,
      })),
      text: root.textContent,
    }
  })()`)
  assert.equal(geometry.allChildrenAreElements, true, `${label}: ${JSON.stringify(geometry)}`)
  assert.match(geometry.text, /^\(tablespace: fast_ssdORtablespace: archive\)AND\(.+OR.+\)$/)
  assert.deepEqual(geometry.syntax.map(({ text }) => text), ["(", "OR", ")", "AND", "(", "OR", ")"], `${label}: ${JSON.stringify(geometry)}`)
  assert.deepEqual(geometry.syntax.map(({ kind }) => kind), ["parenthesis", "connector", "parenthesis", "connector", "parenthesis", "connector", "parenthesis"], `${label}: ${JSON.stringify(geometry)}`)
  assert.equal(geometry.predicate.fontSize, 11, `${label}: ${JSON.stringify(geometry)}`)
  assert.ok(geometry.syntax.every(({ fontSize }) => fontSize < geometry.predicate.fontSize), `${label}: ${JSON.stringify(geometry)}`)
  assert.ok(geometry.syntax.every(({ color }) => color !== geometry.predicate.color), `${label}: ${JSON.stringify(geometry)}`)
  assert.ok(geometry.syntax.every(({ background, border }) => background === "rgba(0, 0, 0, 0)" && border.every((width) => width === "0px")), `${label}: ${JSON.stringify(geometry)}`)
  assert.ok(geometry.syntax.every(({ geometry: token }) => Math.abs(token.height - geometry.predicate.height) <= 0.5), `${label}: ${JSON.stringify(geometry)}`)
  assert.ok(geometry.childHeights.every((height) => height <= geometry.predicate.height + 0.5), `${label}: ${JSON.stringify(geometry)}`)
  assert.ok(geometry.rootHeight <= geometry.lineCount * geometry.predicate.height + Math.max(geometry.lineCount - 1, 0) * geometry.rowGap + 1, `${label}: ${JSON.stringify(geometry)}`)
}

export async function assertSearchChipHierarchyMatrix(cdp, label) {
  for (const locale of ["ru", "en"]) {
    await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, `${label} ${locale} locale`)
    for (const width of [360, 800, 1280]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: width === 360 ? 640 : 768, mobile: false, width })
      await settleLayout(cdp)
      await assertSearchChipHierarchy(cdp, `${label} ${locale} ${width}px`)
    }
  }
}

export async function assertHoverGeometryStable(cdp, selector, label) {
  const expression = (position) => `(() => {
    const figure = document.querySelector(${JSON.stringify(selector)})
    const pick = (node) => { const box = node.getBoundingClientRect(); return [box.left, box.top, box.width, box.height] }
    const plot = figure.querySelector('.u-over')
    const box = plot.getBoundingClientRect()
    return {
      point: { x: box.left + box.width * ${position}, y: box.top + box.height * 0.45 },
      boxes: {
        figure: pick(figure), caption: pick(figure.querySelector('figcaption')),
        host: pick(figure.querySelector('.uplot-host')), plot: pick(plot), canvas: pick(figure.querySelector('canvas')),
      },
    }
  })()`
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })`)
  await settleLayout(cdp)
  const before = await cdp.evaluate(expression(0.25))
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...before.point })
  await cdp.waitFor(`document.querySelector(${JSON.stringify(selector)})?.querySelector('[data-testid="chart-hover-readout"]') !== null`, `${label} hover readout`)
  const middle = await cdp.evaluate(expression(0.55))
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...middle.point })
  const after = await cdp.evaluate(expression(0.8))
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...after.point })
  const moved = await cdp.evaluate(expression(0.8))
  for (const key of Object.keys(before.boxes)) {
    for (const current of [middle.boxes[key], moved.boxes[key]]) {
      before.boxes[key].forEach((value, index) => assert.ok(Math.abs(value - current[index]) <= 0.75, `${label} ${key} moved: ${JSON.stringify({ after: moved.boxes, before: before.boxes })}`))
    }
  }
}
