import type { Translate } from "./help"

export function ReasonChip(props: Readonly<{
  measure: string
  op: "le" | "gt" | "eq"
  threshold: string
  variant: string
  overrideLabel?: string
  onOverride?: () => void
  manual?: boolean
  t: Translate
}>) {
  const { measure, op, threshold, variant, overrideLabel, onOverride, manual = false, t } = props
  if (manual) {
    return (
      <span className="reason-chip" role="status">
        ⟲ {t("reason.manual")}: {variant}
        {overrideLabel && <> · <button type="button" className="reason-chip__override" onClick={onOverride}>{overrideLabel}</button></>}
      </span>
    )
  }
  const symbol = op === "le" ? "≤" : op === "gt" ? ">" : "="

  return (
    <span className="reason-chip" role="status">
      ⟲ <b>{measure} {symbol} {threshold}</b> → {variant}
      {overrideLabel && <> · <button type="button" className="reason-chip__override" onClick={onOverride}>{overrideLabel}</button></>}
    </span>
  )
}
