/** Protocol-injected user envelopes are not messages authored by the user. */
export function isInternalRuntimeUserText(value: string): boolean {
  const text = value.trimStart();
  const recoveryTask = text.match(/^<codex_internal_(?:context|continuation)_recovery>[\s\S]*?<\/codex_internal_(?:context|continuation)_recovery>\s*([\s\S]+)$/);
  if (recoveryTask && recoveryTask[1].trim()) return false;
  return text.startsWith('<environment_context>')
    || /^<codex_internal_context\s+source=["']goal["']\s*>\s*Continue working toward the active thread goal\./.test(text)
    || text.startsWith('<codex_internal_context_recovery>')
    || text.startsWith('<codex_internal_continuation_recovery>')
    || text.startsWith('<codex_internal_retry>')
    || text.startsWith('<recommended_plugins>')
    || text.startsWith('<permissions instructions>')
    || text.startsWith('<app-context>')
    || text.startsWith('<codex_document_context>')
    || /^# AGENTS\.md instructions(?:\r?\n|$)/.test(text)
    || /^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/.test(text)
    || /^<skill>\s*<name>[^<]+<\/name>\s*<path>[^<]+SKILL\.md<\/path>/.test(text);
}

export function visibleRuntimeUserText(value: string): string {
  const text = value.trimStart();
  const match = text.match(/^<codex_internal_(?:context|continuation)_recovery>[\s\S]*?<\/codex_internal_(?:context|continuation)_recovery>\s*([\s\S]+)$/);
  return (match?.[1] ?? text).trim();
}
