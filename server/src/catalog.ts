// The providers, models and efforts the Approve form offers. The only place the lists live: to add a model, edit
// this file and redeploy the server.
export type ModelEntry = { id: string | null; label: string; efforts: string[] }; // id null = the harness's default model
export type Provider = { harness: 'claude-code' | 'codex'; label: string; models: ModelEntry[] };

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const BASE = ['low', 'medium', 'high', 'xhigh'];
const MAX = [...BASE, 'max'];
const ULTRA = [...MAX, 'ultra'];

export const CATALOG: Provider[] = [
  {
    harness: 'claude-code', label: 'Claude Code',
    models: [
      { id: null, label: 'Default', efforts: CLAUDE_EFFORTS },
      { id: 'claude-fable-5-2', label: 'Fable 5.2', efforts: CLAUDE_EFFORTS },
      { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: CLAUDE_EFFORTS },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: CLAUDE_EFFORTS },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: CLAUDE_EFFORTS },
    ],
  },
  {
    harness: 'codex', label: 'Codex',
    models: [
      { id: null, label: 'Default', efforts: BASE },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ULTRA },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ULTRA },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra', efforts: ULTRA },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ULTRA },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ULTRA },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol', efforts: ULTRA },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: MAX },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', efforts: ULTRA },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', efforts: ULTRA },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', efforts: MAX },
      { id: 'gpt-5.5', label: 'GPT-5.5', efforts: BASE },
    ],
  },
];

export const HARNESS_IDS: string[] = CATALOG.map((p) => p.harness);

// Error text, or null when the combination is allowed. A null effort is always allowed.
export function checkChoice(harness: string, model: string | null, effort: string | null): string | null {
  const p = CATALOG.find((x) => x.harness === harness);
  if (!p) return `harness ${harness} is not known; choose one of: ${HARNESS_IDS.join(', ')}`;
  const m = p.models.find((x) => x.id === model);
  if (!m) return `model ${model} is not known for ${harness}; choose one of: ${p.models.filter((x) => x.id !== null).map((x) => x.id).join(', ')}`;
  if (effort !== null && !m.efforts.includes(effort)) {
    return m.efforts.length === 0
      ? `model ${model ?? 'default'} takes no effort for ${harness}`
      : `effort ${effort} is not known for ${model ?? 'the default model'} on ${harness}; choose one of: ${m.efforts.join(', ')}`;
  }
  return null;
}
