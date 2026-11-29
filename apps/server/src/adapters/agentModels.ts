import type { AgentConfig } from '../types.js';

export const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
export const AGY_DEFAULT_MODEL = 'gemini-4-neon-medium';
export const AGY_MODELS = [
  { id: AGY_DEFAULT_MODEL, label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' }
];
export const DSH_PROVIDER = 'deepseek-official';
export const DSH_MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }
];

export function splitModelArgs(config: AgentConfig): { model: string | null; args: string[] } {
  if (config.id === 'deepseek') return { model: null, args: config.extraArgs };

  let model: string | null = null;
  const args: string[] = [];
  for (let index = 0; index < config.extraArgs.length; index++) {
    const arg = config.extraArgs[index];
    const next = config.extraArgs[index + 1];
    const isCodex = config.id === 'codex';
    const configOverride = isCodex && (arg === '-c' || arg === '--config') && /^\s*model\s*=/.test(next ?? '');
    const inlineConfig = isCodex ? arg.match(/^(?:--config=|-c=?)\s*model\s*=\s*(.+)$/) : null;
    const longModel = arg.match(/^--model=(.+)$/);
    const shortModel = isCodex ? arg.match(/^-m=?([^=-].*)$/) : null;
    const inlineModel = inlineConfig ?? longModel ?? shortModel;
    if (configOverride || ((arg === '--model' || (isCodex && arg === '-m')) && next && !next.startsWith('-'))) {
      model = (configOverride ? next.split('=').slice(1).join('=') : next).trim().replace(/^(['"])(.*)\1$/, '$2');
      index++;
    } else if (inlineModel) {
      model = inlineModel[1].replace(/^(['"])(.*)\1$/, '$2');
    } else {
      args.push(arg);
    }
  }
  return { model, args };
}
