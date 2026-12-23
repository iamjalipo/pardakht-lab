export const AXES = {
  payment: ['paid', 'failed', 'cancelled', 'expired', 'pending'],
  callback: ['genuine', 'forged', 'duplicate', 'concurrent', 'contradictory', 'late', 'missing', 'with_reconcile', 'early_failure'],
  id: ['correct', 'unknown', 'foreign', 'used'],
  amount: ['exact', 'under', 'over', 'tenfold', 'tenth'],
  verify: ['ok', 'already', 'slow', 'drop', 'http500', 'garbage', 'temporary'],
};

/** These callbacks need the app's reconcile hook. */
export const NEEDS_RECONCILE = ['late', 'missing', 'with_reconcile'];

/** Why a combination cannot happen, or null when it can. */
export function impossible({ payment, callback, id, amount, verify }) {
  if (payment !== 'paid' && amount !== 'exact') return 'no money moved, so there is no paid amount to vary';
  if (payment !== 'paid' && verify === 'already') return 'an unpaid payment cannot be already verified';
  if (callback === 'early_failure' && payment !== 'pending') return 'a failure callback is only early while the payer is still paying';
  if (payment === 'pending' && id === 'correct' && !['forged', 'missing', 'early_failure'].includes(callback)) return 'the payer has not finished, so the gateway has sent no callback';
  if (id !== 'correct') {
    if (payment === 'paid') return 'the order is really paid, so a wrong id proves nothing';
    if (!['forged', 'concurrent'].includes(callback)) return 'a wrong id only arrives in a forged callback';
  }
  return null;
}

export function buildScenarios() {
  const list = [];
  const excluded = {};
  for (const fault of ['drop', 'http500', 'garbage', 'slow']) list.push({ id: `start/${fault}`, start: fault });
  for (const payment of AXES.payment) {
    for (const id of AXES.id) {
      for (const callback of AXES.callback) {
        for (const amount of AXES.amount) {
          for (const verify of AXES.verify) {
            const scenario = { payment, callback, id, amount, verify };
            const reason = impossible(scenario);
            if (reason) excluded[reason] = (excluded[reason] || 0) + 1;
            else list.push({ ...scenario, idKind: id, id: [payment, callback, id, amount, verify].join('/') });
          }
        }
      }
    }
  }
  return { list, excluded };
}

export function selectScenarios(list, { level = 'full', ids, filter } = {}) {
  let chosen = list;
  if (ids?.length) {
    const wanted = new Set(ids);
    chosen = list.filter((s) => wanted.has(s.id));
    const missing = ids.filter((id) => !chosen.some((s) => s.id === id));
    if (missing.length) throw new Error(`Unknown scenario: ${missing.join(', ')}`);
    return chosen;
  }
  if (filter) chosen = chosen.filter((s) => s.id.includes(filter));
  if (level === 'quick') {
    chosen = chosen.filter((s) => s.start || [s.callback !== 'genuine', s.idKind !== 'correct', s.amount !== 'exact', s.verify !== 'ok'].filter(Boolean).length <= (s.idKind === 'correct' ? 1 : 2));
  }
  return chosen;
}
