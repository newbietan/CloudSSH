/** Visit each {{var}} once. The first closing brace must be followed by another. */
function* placeholders(command: string) {
  let cursor = 0;
  for (;;) {
    const start = command.indexOf('{{', cursor);
    if (start < 0) return;
    const close = command.indexOf('}', start + 2);
    if (close < 0) return;
    cursor = close + 1;
    if (command[cursor] !== '}') continue;
    cursor++;
    const name = command.slice(start + 2, close).trim();
    if (name) yield { start, end: cursor, name };
  }
}

/** 提取参数名，保持出现顺序并去重。 */
export function extractSnippetVariables(command: string): string[] {
  const names = new Set<string>();
  for (const { name } of placeholders(command)) names.add(name);
  return [...names];
}

/** 未指定的占位符保持原样；不对用户填入的值做二次替换。 */
export function resolveSnippetVariables(
  command: string,
  values: Record<string, string>
): string {
  let cursor = 0;
  const parts: string[] = [];
  for (const { start, end, name } of placeholders(command)) {
    if (!Object.hasOwn(values, name)) continue;
    parts.push(command.slice(cursor, start), values[name]);
    cursor = end;
  }
  parts.push(command.slice(cursor));
  return parts.join('');
}
