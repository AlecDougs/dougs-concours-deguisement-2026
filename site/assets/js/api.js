// Appels RPC Supabase (PostgREST) sans dépendance : seule la clé anon/publishable est utilisée.
const cfg = window.APP_CONFIG || {};

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export function isConfigured() {
  return Boolean(cfg.supabaseUrl && cfg.supabaseAnonKey);
}

async function rpc(fn, args = {}, { signal } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    apikey: cfg.supabaseAnonKey,
  };
  // Clé anon « legacy » (JWT) : la passerelle l'attend aussi en Bearer.
  // Les nouvelles clés sb_publishable_… ne doivent pas y figurer.
  if (String(cfg.supabaseAnonKey).startsWith('eyJ')) headers.Authorization = `Bearer ${cfg.supabaseAnonKey}`;
  let res;
  try {
    res = await fetch(`${cfg.supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers, body: JSON.stringify(args), signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('network', 0);
  }
  if (!res.ok) throw new ApiError(`http_${res.status}`, res.status);
  return res.json();
}

export const api = {
  status: () => rpc('get_status'),
  search: (q, signal) => rpc('search_employees', { q }, { signal }),
  identify: (email, startDate) => rpc('identify', { p_email: email, p_start_date: startDate }),
  castVote: (email, startDate, candidateId, deviceToken) => rpc('cast_vote', {
    p_email: email, p_start_date: startDate, p_candidate_id: candidateId, p_device_token: deviceToken,
  }),
  results: (email, startDate) => rpc('get_results', { p_email: email, p_start_date: startDate }),
  // Après la clôture : classement pour tout le monde, sans identification.
  finalResults: () => rpc('get_final_results'),
};
