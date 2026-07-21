'use strict';

// servicenow-core — cliente REST unificado do AI Bridge.
// Fonte única: era byte-idêntico entre servicenow-catalog e servicenow-slm.
// NÃO chama dotenv aqui — o host (server.js) já carrega o .env. Lê as credenciais
// do process.env de forma preguiçosa (por request), para não depender da ordem
// de carregamento no boot.

function baseUrl() {
  const instance = process.env.SERVICENOW_INSTANCE;
  if (!instance) throw new Error('SERVICENOW_INSTANCE não definido no ambiente');
  return `${instance}/api/1851835/ai_adapter_rest`;
}

function getAuthHeader() {
  const user = process.env.SERVICENOW_USER;
  const password = process.env.SERVICENOW_PASSWORD;
  if (!user || !password) throw new Error('SERVICENOW_USER/SERVICENOW_PASSWORD não definidos no ambiente');
  return 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
}

async function request(method, path, body = null) {
  const options = {
    method,
    headers: {
      Authorization: getAuthHeader(),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(`${baseUrl()}${path}`, options);
  const data = await res.json();

  if (!res.ok || data.error) {
    const msg = data.error?.detail || data.error?.message || `HTTP ${res.status}`;
    throw new Error(`[${method} ${path}] ${msg}`);
  }
  return data.result;
}

module.exports = {
  async get(table, params = {}) {
    const qs = new URLSearchParams(params).toString();
    return request('GET', `/${table}${qs ? '?' + qs : ''}`);
  },
  async getOne(table, sysId) {
    return request('GET', `/${table}?sys_id=${sysId}`);
  },
  async create(table, data) {
    return request('POST', `/${table}`, { data });
  },
  async update(table, sysId, data) {
    return request('PUT', `/${table}/${sysId}`, { data });
  },
  async updateByQuery(table, query, data) {
    const encoded = encodeURIComponent(query);
    return request('PUT', `/${table}/_?sysparm_query=${encoded}`, { data });
  },
};
