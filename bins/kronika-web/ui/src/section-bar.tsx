import type { ReactNode } from "react"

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

  return (
    <div className="section-bar" role="group" aria-label={title} data-testid={testid}>
      <span className="section-bar__title">{title}</span>
      {tabs && <div className="section-bar__tabs">{tabs}</div>}
      {reason}
      {children}
      <span className="section-bar__counters">{counters}</span>
    </div>
  )
}
