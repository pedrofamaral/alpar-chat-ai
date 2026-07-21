'use strict';

// servicenow-core — lógica de Update Set (versão DINÂMICA, do servicenow-catalog).
// setCurrent() resolve o sys_id do usuário via sys_user em runtime — não usa
// USER_PREF_SYS_ID fixo (a versão frágil do servicenow-slm foi descartada).
// Regra Alpar: nunca usar o Default; sempre setCurrent() antes de criar registro.

const api = require('./api-client');

const TABLE = 'sys_update_set';

module.exports = {
  // Lista update sets in-progress (exclui o Default)
  async listActive() {
    const res = await api.get(TABLE, {
      sysparm_query: 'state=in progress^nameNOT LIKEDefault',
      sysparm_fields: 'sys_id,name,description,state,sys_created_on',
      sysparm_orderby: 'sys_created_on',
      sysparm_order_direction: 'desc',
      sysparm_limit: 20,
    });
    return res?.result ?? res;
  },

  async create({ name, description = '', scope } = {}) {
    const data = { name, description, state: 'in progress' };
    if (scope) { data.application = scope; data.sys_scope = scope; }
    return api.create(TABLE, data);
  },

  async getById(sysId) {
    return api.getOne(TABLE, sysId);
  },

  // Seta o Update Set como corrente para o usuário da API via sys_user_preference,
  // resolvendo o sys_id do usuário dinamicamente. Equivale ao seletor de globo da UI.
  //
  // ⚠️ NOME DA PREFERÊNCIA — descoberto no teste e2e de 2026-07-20:
  // a versão anterior gravava "sys_update_set_current", que o ServiceNow NÃO lê.
  // A preferência ficava correta, a tool reportava sucesso, e TODO registro caía
  // no Default (comprovado: 3 update sets com 0 itens cada). Os nomes que o
  // ServiceNow realmente consulta são:
  //   sys_update_set            → update set corrente da sessão
  //   updateSetForScope<scope>  → idem, por escopo ("global" no nosso caso)
  // Gravamos os dois; "sys_update_set_current" fica só por compatibilidade.
  async setCurrent(updateSetSysId, { scope = 'global' } = {}) {
    const user = process.env.SERVICENOW_USER;

    const userRes = await api.get('sys_user', {
      sysparm_query: `user_name=${user}`,
      sysparm_fields: 'sys_id,user_name',
      sysparm_limit: 1,
    });
    const userRecord = Array.isArray(userRes) ? userRes[0] : userRes?.result?.[0] ?? userRes;
    if (!userRecord?.sys_id) throw new Error(`Usuário "${user}" não encontrado em sys_user`);
    const userSysId = userRecord.sys_id;

    const upsert = async (name) => {
      const res = await api.get('sys_user_preference', {
        sysparm_query: `user=${userSysId}^name=${name}`,
        sysparm_fields: 'sys_id,value',
        sysparm_limit: 1,
      });
      const existing = Array.isArray(res) ? res[0] : res?.result?.[0] ?? res;
      if (existing?.sys_id) {
        await api.update('sys_user_preference', existing.sys_id, { value: updateSetSysId });
        return `${name}=atualizada`;
      }
      await api.create('sys_user_preference', {
        user: userSysId, name, value: updateSetSysId, type: 'string',
      });
      return `${name}=criada`;
    };

    const prefs = [
      await upsert('sys_update_set'),
      await upsert(`updateSetForScope${scope}`),
      await upsert('sys_update_set_current'), // legado
    ];

    return { ok: true, updateSetSysId, user, prefs };
  },
};
