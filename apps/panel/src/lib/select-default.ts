/**
 * A ref for a controlled `<select>` that marks the chosen option as its
 * default. A controlled select marks none, so when a dialog resets its forms
 * on open the select falls back to its first option, shows it and posts it,
 * while state still says something else was chosen (or nothing).
 *
 * @example
 * <select value={kind} onChange={…} ref={keepSelectDefault(kind)}>…</select>
 */
export function keepSelectDefault(value: string): (select: { options: ArrayLike<{ value: string; defaultSelected: boolean }> } | null) => void {
  return (select) => {
    if (!select) return;
    for (const option of Array.from(select.options)) option.defaultSelected = option.value === value;
  };
}
