// Loaded inside the local Harness process so the credential stays with Harness.
export const name = 'aiwork-runtime-probe';
export const inject = ['credentials', 'llm'];

export function apply(ctx) {
  void readRuntime(ctx).then((result) => {
    process.stdout.write(`AIWORK_DSH_RUNTIME ${JSON.stringify(result)}\n`, () => ctx.get('appExit')(0));
  });
}

async function readRuntime(ctx) {
  const fallback = { status: 'probe-failed', models: [] };
  try {
    await ctx.get('loader')?.await();
    const baseURL = ctx.get('launchEnvironment')?.get('DEEPSEEK_BASE_URL')?.value;
    if (baseURL && new URL(baseURL).origin !== 'https://api.deepseek.com') {
      return { ...fallback, status: 'unsupported-endpoint' };
    }
    const key = (await ctx.credentials.resolve('DEEPSEEK_API_KEY'))?.value;
    if (!key) return { ...fallback, status: 'missing-key' };

    const [balance, modelResult] = await Promise.allSettled([
      readBalance(key),
      ctx.llm.listModels('deepseek-official')
    ]);
    return {
      ...(balance.status === 'fulfilled' ? balance.value : { status: 'network-error' }),
      models: modelResult.status === 'fulfilled' ? modelResult.value.map(({ id, name, displayName }) => ({
        id, label: displayName ?? name ?? id
      })) : []
    };
  } catch {
    return fallback;
  }
}

async function readBalance(key) {
  const response = await fetch('https://api.deepseek.com/user/balance', {
    headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(6_000)
  });
  if (response.status === 401 || response.status === 403) return { status: 'invalid-key' };
  if (!response.ok) return { status: 'service-error' };
  const { is_available, balance_infos } = await response.json();
  return {
    status: 'ready',
    balance: {
      is_available,
      balance_infos: Array.isArray(balance_infos) ? balance_infos.map(({ currency, total_balance }) => ({ currency, total_balance })) : []
    }
  };
}
