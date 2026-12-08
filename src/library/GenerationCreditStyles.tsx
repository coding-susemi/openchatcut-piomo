// A local style resource for the panel's standalone and editor render paths.
export function GenerationCreditStyles() {
  return <style href="generation-credit-enhance" precedence="panel">{`
.cc-gen-credit, .cc-gen-enhance, .cc-gen-preview, .cc-gen-preview dl {
  display: grid;
  min-width: 0;
  gap: var(--gen-gap);
  overflow-wrap: anywhere;
}
.cc-gen-enhance > button { justify-self: start; }
.cc-gen-credit { padding-block-start: var(--gen-inset); border-top: 1px solid var(--cc-border); }
.cc-gen-credit-row, .cc-gen-credit-reading, .cc-gen-cap, .cc-gen-preview-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--gen-gap);
}
.cc-gen-credit-row { justify-content: space-between; }
.cc-gen-refresh { display: inline-grid; place-items: center; }
.cc-gen-refresh > span { grid-area: 1 / 1; }
.cc-gen-credit-reading, .cc-gen-cap { color: var(--cc-text-muted); }
.cc-gen-credit-reading strong { color: var(--cc-text); }
.cc-gen-credit-reading :is(time, small) { font-size: inherit; }
.cc-gen-credit { font-variant-numeric: tabular-nums; }
.cc-gen-credit > [role="status"]:lang(ko) { word-break: keep-all; }
.cc-gen-cap input {
  box-sizing: border-box;
  width: calc(3 * var(--gen-control));
  max-width: 100%;
  min-height: var(--gen-control);
  padding: var(--gen-unit) var(--gen-gap);
  border: 1px solid var(--cc-text-dim);
  border-radius: var(--gen-unit);
  background: var(--cc-inset);
  color: var(--cc-text);
  font: inherit;
}
.cc-gen-cap input:disabled { background: var(--cc-panel); color: var(--cc-text-muted); }
.cc-gen-preview { padding: var(--gen-inset); border-radius: var(--gen-unit); background: var(--cc-panel-alt); }
.cc-gen-preview dl, .cc-gen-preview dd, .cc-gen-preview p { margin: 0; }
.cc-gen-preview dt { color: var(--cc-text-muted); }
.cc-gen-preview p { white-space: pre-wrap; }
`}</style>;
}
