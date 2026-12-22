import { useId, type ReactNode } from "react"

import type { Translate } from "./help"

interface Props {
  kind: "state" | "chart" | "activity" | "events" | "table" | "data" | "detail" | "info"
  title: string | ReactNode
  sub?: string
  value?: string
  actions?: ReactNode
  className?: string
  headExtra?: ReactNode
  label?: string
  collapsed?: boolean
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  testid?: string
  children?: ReactNode
  t: Translate
}

export function Tile(props: Readonly<Props>) {
  const {
    actions,
    className,
    headExtra,
    collapsed = false,
    children,
    expandable = false,
    expanded,
    kind,
    onToggle,
    label,
    sub,
    t,
    testid,
    title,
    value,
  } = props
  const titleId = useId()

  return (
    <section
      aria-label={label}
      aria-labelledby={titleId}
      className={`tile tile--${kind}${collapsed ? " tile--collapsed" : ""}${className ? ` ${className}` : ""}`}
      data-testid={testid}
    >
      <header className="tile__head">
        <span className="tile__title" id={titleId}>{title}</span>
        {sub && <span className="tile__sub">{sub}</span>}
        {value && <span className="tile__value">{value}</span>}
        {headExtra}
        <span className="tile__spacer"></span>
        {actions}
        {expandable && <button type="button" className="tile__expand" aria-expanded={expanded ?? false} aria-label={t(collapsed ? "tile.collapsed" : expanded ? "tile.collapse" : "tile.expand")} onClick={onToggle}>⤢</button>}
      </header>
      <div className="tile__body">{collapsed ? null : children}</div>
    </section>
  )
}
