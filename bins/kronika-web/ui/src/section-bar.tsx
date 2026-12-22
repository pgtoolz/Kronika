import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react"

interface Props {
  title: string
  tabs?: ReactNode
  counters?: ReactNode
  children?: ReactNode
  reason?: ReactNode
  testid?: string
}

export function SectionBar(props: Readonly<Props>) {
  const { children, counters, reason, tabs, testid, title } = props
  const tabsNode = useRef<HTMLDivElement>(null)
  const updateOverflow = useCallback(() => {
    const node = tabsNode.current
    if (node === null) return
    // Native Safari can retain a stale scrollport after a window resize.
    node.style.overflowX = node.scrollWidth > node.clientWidth + 1 ? "auto" : "visible"
  }, [])
  useLayoutEffect(updateOverflow)
  useEffect(() => {
    const node = tabsNode.current
    if (node === null) return
    const observer = new ResizeObserver(updateOverflow)
    observer.observe(node)
    return () => observer.disconnect()
  }, [updateOverflow])
  return (
    <div className="section-bar" role="group" aria-label={title} data-testid={testid}>
      <span className="section-bar__title">{title}</span>
      {tabs && <div className="section-bar__tabs" ref={tabsNode}>{tabs}</div>}
      {reason}
      {children}
      <span className="section-bar__counters">{counters}</span>
    </div>
  )
}
