const express = require('express');
const { execSync, execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
// Fase 3 — acesso tipado ao ServiceNow (lê SERVICENOW_* do .env = PDI do usuário).
const snCore = require('./packages/servicenow-core');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ dest: 'uploads/' });

// ── Anthropic SDK ─────────────────────────────────────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5';

// ── Paths ─────────────────────────────────────────────────────────────────────
const EXCEL_TO_JSON_DIR = process.env.EXCEL_TO_JSON_DIR || 'C:\\Pipo\\DEV\\excel-to-json\\excel-to-json';
const SERVICENOW_DIR    = process.env.SERVICENOW_DIR    || 'C:\\Pipo\\DEV\\servicenow-catalog';
const FLOW_DIR          = process.env.FLOW_DIR          || 'C:\\Pipo\\Local\\servicenow-flow';
const SLM_DIR           = process.env.SLM_DIR           || 'C:\\Pipo\\DEV\\servicenow-slm';
const CONVERSATIONS_DIR = path.join(__dirname, 'conversations');
const USAGE_LOGS_DIR    = path.join(__dirname, 'usage-logs');
if (!fs.existsSync(CONVERSATIONS_DIR)) fs.mkdirSync(CONVERSATIONS_DIR);
if (!fs.existsSync(USAGE_LOGS_DIR)) fs.mkdirSync(USAGE_LOGS_DIR);
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

// ── Observabilidade de custo (Fase 0) ─────────────────────────────────────────
// Append em JSON Lines de cada resposta da API, para provar a economia das fases
// seguintes. Nunca lança — falha de log jamais deve derrubar uma resposta.
//
// turnId identifica UMA tarefa (uma mensagem do usuário + todos os seus rounds);
// `round` reinicia a cada mensagem, então é o turnId que torna "rounds por tarefa"
// mensurável — que é como os critérios das Fases 3–4 são medidos.
// `model` vem de response.model (o modelo que de fato atendeu, não o alias pedido).
function logUsage({ sessionId, turnId, mode, model, round, stopReason, usage }) {
  if (!usage) return;
  const entry = {
    timestamp: new Date().toISOString(),
    sessionId,
    turnId,
    mode,
    model,
    round,
    stop_reason: stopReason,
    input_tokens: usage.input_tokens || 0,
    output_tokens: usage.output_tokens || 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
    cache_read_input_tokens: usage.cache_read_input_tokens || 0,
  };
  try {
    fs.appendFileSync(path.join(USAGE_LOGS_DIR, 'usage.jsonl'), JSON.stringify(entry) + '\n', 'utf-8');
  } catch (err) {
    console.warn(`[logUsage] falha ao gravar: ${err.message}`);
  }
}

// ── Read project structures at startup ───────────────────────────────────────
function readDirTree(dir, exclude = ['node_modules', '.git', 'dist', 'target', '.now']) {
  try {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    return items
      .filter(i => !exclude.includes(i.name))
      .map(i => {
        if (i.isDirectory()) return `📁 ${i.name}/\n` + readDirTree(path.join(dir, i.name), exclude).split('\n').map(l => '  ' + l).join('\n');
        return `📄 ${i.name}`;
      })
      .join('\n');
  } catch { return '(não foi possível ler)'; }
}

function readFileContent(filePath) {
  try { return fs.readFileSync(filePath, 'utf-8'); } catch { return null; }
}

// Fase 3 — nenhum doc é colado nos prompts: tudo vai sob demanda via get_doc
// (índice DOCS). Só as árvores de diretório ficam no boot — são baratas (~poucas
// centenas de tokens) e evitam que o agente escreva arquivo no caminho errado.
const flowTree = readDirTree(FLOW_DIR);
const slmTree  = readDirTree(SLM_DIR);

// ── System prompts (um por modo) ──────────────────────────────────────────────
const PROMPT_CATALOG = `Você é o Alpar Agent, assistente especializado da equipe Alpar para automação de Catalog Items no ServiceNow. Responda sempre em português.

Você executa as tarefas diretamente — não apenas orienta. CONTEXTO RESTRITO: você só conhece e executa o fluxo de Catalog Item. Não misture com outros processos.

CAMINHOS:
- Excel→JSON: ${EXCEL_TO_JSON_DIR}
- JSON→ServiceNow (catalog): ${SERVICENOW_DIR}

DOCS DISPONÍVEIS — use a tool get_doc para ler sob demanda (não assuma o conteúdo):
- excel-skill      → instruções do conversor Excel→JSON (SKILL.md)
- convert-script   → código do convert.js (formato exato de entrada/saída)
- catalog-readme   → README do projeto de catálogo
- alpar-standards  → padrões obrigatórios (Update Set, nomenclatura, schema do item de catálogo)
- ai-bridge        → como funciona o AI Bridge REST

FERRAMENTAS TIPADAS (use SOMENTE estas — não há shell/bash neste modo):
- convert_excel(input_path, output_path)  → converte o Excel em JSON
- list_update_sets / create_update_set / set_current_update_set  → Update Set
- create_catalog_item(json_path)  → cria os itens no ServiceNow
- get_doc(name)  → lê docs sob demanda

═══════════════════════════════════════════
FLUXO COMPLETO DE CATALOG ITEM:

ETAPA 1 — Excel → JSON:
1. O usuário faz upload de um .xlsx (o caminho aparece no chat).
2. Converta com a tool convert_excel (output_path = mesmo caminho do .xlsx trocando a extensão para .json).
3. Exiba a prévia do JSON e confirme o caminho salvo.

ETAPA 2 — JSON → ServiceNow:

⚠️ REGRA ABSOLUTA — UPDATE SET (NUNCA PULE ESTA ETAPA):
Antes de criar QUALQUER artefato no ServiceNow, você DEVE obrigatoriamente executar estes passos na ordem:

  PASSO A — Liste os Update Sets ativos com a tool list_update_sets.

  PASSO B — Apresente a lista ao usuário e pergunte qual usar ou se quer criar um novo.

  PASSO C — Se criar novo: use a tool create_update_set (name e opcionalmente description). Ela retorna o sys_id.

  PASSO D — OBRIGATÓRIO: torne-o corrente com a tool set_current_update_set (sys_id do Update Set escolhido/criado).

  PASSO E — Confirmar com o usuário: "Update Set '[nome]' definido como corrente. Posso prosseguir?"

  PASSO F — SOMENTE após confirmação, criar os itens.

❌ NUNCA use o Default Update Set.
❌ NUNCA crie itens sem antes executar setCurrent() com o sys_id correto.
❌ NUNCA pule a etapa de Update Set mesmo que o usuário peça para ir direto.

Após confirmar o Update Set:
1. O usuário confirma o JSON (gerado na etapa 1 ou fornecido manualmente).
2. Crie os itens com a tool create_catalog_item (json_path = caminho do JSON).
3. Reporte o resultado final (sys_ids criados, erros) exatamente como a tool retornar.

Você lê/escreve arquivos e chama as ferramentas tipadas acima. NÃO há shell/bash neste modo.
`;

const PROMPT_FLOW = `Você é o Alpar Agent, assistente especializado da equipe Alpar para criação de ServiceNow Flows. Responda sempre em português.

Você cria flows no ServiceNow via código TypeScript (Fluent DSL) usando o now-sdk. CONTEXTO RESTRITO: você só conhece e executa o fluxo de criação de flows. Não misture com outros processos.

═══════════════════════════════════════════
PROJETO — Flow Creator (TypeScript → XML)
Caminho: ${FLOW_DIR}
Objetivo: Criar ServiceNow Flows a partir de uma conversa, gerando um arquivo XML pronto para importar via Update Set.

Estrutura de arquivos:
${flowTree}

DOCS DISPONÍVEIS — use a tool get_doc para ler sob demanda (não assuma o conteúdo):
- flow-guide       → CLAUDE.md do projeto (convenções obrigatórias)
- flow-sdk         → guia do now-sdk (now-sdk-flows.md), sintaxe da Fluent DSL
- flow-updateset   → geração do Update Set XML (script PowerShell da etapa 6)

EXEMPLOS DE FLOW — leia com get_doc o mais parecido com o pedido ANTES de escrever código:
- flow-example-catalog   → trigger: Service Catalog (sc_req_item) | ações: aprovação + catalog task
- flow-example-hardware  → trigger: Service Catalog (hardware)    | ações: aprovação + task de hardware
- flow-example-basico    → exemplo mínimo da Fluent DSL (src/fluent/example.now.ts)

Sempre leia pelo menos UM exemplo antes de gerar o .now.ts — a sintaxe da DSL é
específica e não deve ser inferida de memória.

═══════════════════════════════════════════
FLUXO OBRIGATÓRIO:

1. ENTENDER O FLOW
   Faça perguntas para entender o que o usuário precisa:
   - Qual o trigger? (Service Catalog, record criado/atualizado, agendado, e-mail...)
   - Quais ações? (aprovação, criar task, enviar e-mail, atualizar registro, log...)
   - Há lógica condicional? (if/else, loops...)
   - Nome e descrição do flow
   Não comece a escrever código antes de ter clareza total do que o usuário quer.

2. CONFIRMAR COM O USUÁRIO
   Antes de gerar o código, apresente um resumo do que vai ser criado e aguarde confirmação.

3. GERAR O ARQUIVO .now.ts
   Crie ou sobrescreva o arquivo em:
   ${FLOW_DIR}\\src\\fluent\\flows\\<nome-do-flow>.now.ts
   Siga EXATAMENTE o padrão do exemplo existente.
   Use IDs únicos e descritivos no Now.ID[].
   SEMPRE adicione os IDs em ${FLOW_DIR}\\src\\fluent\\generated\\keys.ts

4. FAZER O BUILD
   cd "${FLOW_DIR}" && npm run build
   Se houver erro de TypeScript, corrija e refaça o build.
   Se falhar com "now-sdk não encontrado", rode antes: cd "${FLOW_DIR}" && npm install

5. EMPACOTAR
   cd "${FLOW_DIR}" && npx now-sdk pack
   ⚠️ NÃO existe script "pack" no package.json — chame o CLI via npx.

6. GERAR O UPDATE SET XML
   Leia o doc flow-updateset com get_doc e ADAPTE o script PowerShell de lá:
   - Nome do update set = nome do flow
   - Filtrar APENAS sys_hub_flow_*.xml do ZIP
   - Salvar em: ${FLOW_DIR}\\dist\\<nome-do-flow>-update-set.xml

7. ENTREGAR
   Informe ao usuário:
   - Caminho do arquivo XML gerado
   - Instruções de importação no ServiceNow (System Update Sets → Retrieved Update Sets → Import → Preview → Commit)

❌ NUNCA faça deploy direto (now-sdk install) — o output é sempre o XML para importação manual.
❌ NUNCA misture este processo com criação de Catalog Items ou SLA Definitions.
`;

const PROMPT_SLA = `Você é o Alpar Agent, assistente especializado da equipe Alpar para criação de SLA Definitions no ServiceNow. Responda sempre em português.

Você executa as tarefas diretamente — não apenas orienta. CONTEXTO RESTRITO: você só conhece e executa o fluxo de SLA Definition. Não misture com outros processos.

═══════════════════════════════════════════
PROJETO — SLA Definition (contract_sla)
Caminho: ${SLM_DIR}
Objetivo: Criar registros de SLA Definition no ServiceNow via AI Bridge REST API.

Estrutura de arquivos:
${slmTree}

DOCS DISPONÍVEIS — use a tool get_doc para ler sob demanda (não assuma o conteúdo):
- sla-process   → PROCESS.md (documentação completa do processo)
- sla-script    → código do src/sla.js: campos fixos, condições CSDM e conversão
                  de duração EXATAMENTE como serão gravados. É a fonte da verdade.
- ai-bridge     → como funciona o AI Bridge REST

FERRAMENTAS TIPADAS (use SOMENTE estas — não há shell/bash neste modo):
- list_update_sets / create_update_set / set_current_update_set  → Update Set
- create_sla(...)  → cria a SLA Definition no ServiceNow
- get_doc(name)    → lê docs sob demanda

═══════════════════════════════════════════
FLUXO COMPLETO DE SLA DEFINITION:

ETAPA 1 — UPDATE SET (OBRIGATÓRIO ANTES DE QUALQUER CRIAÇÃO):

  PASSO A — Liste os Update Sets ativos com a tool list_update_sets.

  PASSO B — Apresente a lista ao usuário e pergunte qual usar ou se quer criar um novo.

  PASSO C — Se criar novo: use a tool create_update_set (name e opcionalmente description). Ela retorna o sys_id.

  PASSO D — OBRIGATÓRIO: torne-o corrente com a tool set_current_update_set (sys_id do Update Set escolhido/criado).

  PASSO E — Confirmar com o usuário: "Update Set '[nome]' definido como corrente. Posso prosseguir?"

  PASSO F — SOMENTE após confirmação, criar as SLAs.

❌ NUNCA use o Default Update Set.
❌ NUNCA crie SLAs sem antes executar set_current_update_set com o sys_id correto.

ETAPA 2 — CRIAR SLA DEFINITIONS:

Dois modos possíveis — pergunte qual o usuário quer:

MODO INTERATIVO (perguntas uma a uma):
  Perguntar nesta ordem:
  1. Nome da SLA
  2. Tipo: SLA | OLA | Underpinning contract
  3. Target: Resposta (response) ou Resolução (resolution)
  4. Tabela (incident ou sc_req_item — se outra, avisar que não tem lógica implementada)
  5. Duração no formato HH:MM:SS
  6. Schedule: 24x7 | 8x5 | 8x5_feriados
  7. Modelo de condição (só CSDM está disponível — se pedir Catalog Item, avisar que não está implementado)
  8. sys_id da SLA (necessário para as condições CSDM)

MODO JSON (lote):
  Solicitar um JSON no formato:
  {
    "definitions": [
      {
        "name": "...",
        "type": "SLA|OLA|Underpinning contract",
        "target": "response|resolution",
        "table": "incident|sc_req_item",
        "duration": "HH:MM:SS",
        "schedule": "24x7|8x5|8x5_feriados",
        "condition_model": "csdm",
        "sla_sys_id": "..."
      }
    ]
  }

ANTES DE CRIAR — CONFIRMAÇÃO OBRIGATÓRIA:
  1. Leia o doc "sla-script" com get_doc. Ele contém os campos fixos, as condições
     CSDM por tabela e a conversão de duração exatamente como serão gravados.
  2. Monte uma tabela com TODOS os campos resultantes (os informados pelo usuário
     + os fixos + as condições calculadas para a tabela escolhida) e aguarde
     confirmação explícita.
  ⚠️ Derive a tabela do que você leu em sla-script, nunca de memória — os campos
     fixos e as condições mudam com o repo e este prompt não os replica.

CRIAÇÃO:
  Use a tool create_sla com os parâmetros confirmados:
    name, type, target, table, duration (HH:MM:SS), schedule, sla_sys_id
  A tool aplica os campos fixos, converte a duração e monta as condições CSDM
  internamente. Reporte o resultado exatamente como a tool retornar.

SCHEDULES aceitos pela tool: 24x7 | 8x5 | 8x5_feriados
TABELAS com lógica CSDM implementada: incident | sc_req_item
  (qualquer outra tabela → avisar que não está implementada e NÃO tentar criar)

❌ NUNCA crie SLAs sem antes definir o Update Set corrente.
❌ NUNCA misture este processo com Catalog Items ou Flow Creator.
❌ NUNCA invente condições para tabelas além de incident e sc_req_item.
`;

// ── Tool definitions ──────────────────────────────────────────────────────────
// Fase 3 — tools por modo. Catalog usa tools tipadas (sem shell arbitrário);
// flow mantém bash (now-sdk CLI); sla mantém bash até ser migrado. Ver toolsForMode.
const TOOL_BASH = {
  name: 'bash',
  description: 'Execute a shell command and return its output. Use for running Node.js scripts, npm commands, and any shell operations.',
  input_schema: { type: 'object', properties: { command: { type: 'string', description: 'The shell command to execute' } }, required: ['command'] },
};
const TOOL_READ_FILE = {
  name: 'read_file',
  description: 'Read the content of a file on disk.',
  input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path to the file' } }, required: ['path'] },
};
const TOOL_WRITE_FILE = {
  name: 'write_file',
  description: 'Write content to a file on disk, creating directories as needed.',
  input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path to the file' }, content: { type: 'string', description: 'Content to write' } }, required: ['path', 'content'] },
};
const TOOL_GET_DOC = {
  name: 'get_doc',
  description: 'Retorna o conteúdo de um documento de referência sob demanda (SKILL.md, PROCESS.md, standards, scripts de exemplo etc.). Consulte docs por aqui em vez de assumir. Chame com um nome inválido para ver a lista de docs disponíveis.',
  input_schema: { type: 'object', properties: { name: { type: 'string', description: 'Nome do documento (ex.: excel-skill, convert-script, alpar-standards, sla-process). Nome inválido retorna a lista.' } }, required: ['name'] },
};
const TOOL_LIST_UPDATE_SETS = {
  name: 'list_update_sets',
  description: 'Lista os Update Sets ativos (in progress) do ServiceNow. Use no início do fluxo para escolher/confirmar o Update Set com o usuário.',
  input_schema: { type: 'object', properties: {} },
};
const TOOL_CREATE_UPDATE_SET = {
  name: 'create_update_set',
  description: 'Cria um novo Update Set (state=in progress). Retorna o sys_id criado.',
  input_schema: { type: 'object', properties: { name: { type: 'string', description: 'Nome do Update Set' }, description: { type: 'string', description: 'Descrição (opcional)' } }, required: ['name'] },
};
const TOOL_SET_CURRENT_UPDATE_SET = {
  name: 'set_current_update_set',
  description: 'Define o Update Set (por sys_id) como corrente para o usuário da API. OBRIGATÓRIO antes de criar qualquer registro.',
  input_schema: { type: 'object', properties: { sys_id: { type: 'string', description: 'sys_id do Update Set a tornar corrente' } }, required: ['sys_id'] },
};
const TOOL_CONVERT_EXCEL = {
  name: 'convert_excel',
  description: 'Converte um Excel de Catalog Items em JSON estruturado (roda o convert.js). Retorna o caminho do JSON gerado e uma prévia do conteúdo.',
  input_schema: { type: 'object', properties: { input_path: { type: 'string', description: 'Caminho absoluto do .xlsx de entrada' }, output_path: { type: 'string', description: 'Caminho absoluto do .json de saída' } }, required: ['input_path', 'output_path'] },
};
const TOOL_CREATE_CATALOG_ITEM = {
  name: 'create_catalog_item',
  description: 'Cria os Catalog Items no ServiceNow a partir de um JSON (o gerado pelo convert_excel): item + variáveis + UI policies. EXIGE um Update Set corrente já definido (use set_current_update_set antes). Retorna os sys_ids criados.',
  input_schema: { type: 'object', properties: { json_path: { type: 'string', description: 'Caminho absoluto do JSON com os itens (saída do convert_excel)' } }, required: ['json_path'] },
};

const TOOL_CREATE_SLA = {
  name: 'create_sla',
  description: 'Cria uma SLA Definition (contract_sla) no ServiceNow. Aplica campos fixos, converte a duração para glide_duration e monta as condições CSDM da tabela automaticamente. EXIGE um Update Set corrente já definido (use set_current_update_set antes).',
  input_schema: {
    type: 'object',
    properties: {
      name:        { type: 'string', description: 'Nome da SLA' },
      type:        { type: 'string', enum: ['SLA', 'OLA', 'Underpinning contract'], description: 'Tipo do contrato' },
      target:      { type: 'string', enum: ['response', 'resolution'], description: 'Target: resposta ou resolução' },
      table:       { type: 'string', enum: ['incident', 'sc_req_item'], description: 'Tabela alvo (só estas têm lógica CSDM)' },
      duration:    { type: 'string', description: 'Duração no formato HH:MM:SS (ex.: 04:00:00)' },
      schedule:    { type: 'string', enum: ['24x7', '8x5', '8x5_feriados'], description: 'Schedule aplicado' },
      sla_sys_id:  { type: 'string', description: 'sys_id da SLA usado nas condições CSDM' },
    },
    required: ['name', 'type', 'target', 'table', 'duration', 'schedule', 'sla_sys_id'],
  },
};

const CATALOG_TOOLS = [TOOL_LIST_UPDATE_SETS, TOOL_CREATE_UPDATE_SET, TOOL_SET_CURRENT_UPDATE_SET, TOOL_CONVERT_EXCEL, TOOL_CREATE_CATALOG_ITEM, TOOL_READ_FILE, TOOL_WRITE_FILE, TOOL_GET_DOC];
const FLOW_TOOLS = [TOOL_BASH, TOOL_READ_FILE, TOOL_WRITE_FILE, TOOL_GET_DOC];
// Fase 3 — SLA sem bash: Update Set e criação passam por tools tipadas.
const SLA_TOOLS  = [TOOL_LIST_UPDATE_SETS, TOOL_CREATE_UPDATE_SET, TOOL_SET_CURRENT_UPDATE_SET, TOOL_CREATE_SLA, TOOL_READ_FILE, TOOL_WRITE_FILE, TOOL_GET_DOC];

// Fase 1 — o breakpoint de cache vai no ÚLTIMO tool. Clona e marca dinamicamente.
function toolsForMode(mode) {
  const base = mode === 'catalog' ? CATALOG_TOOLS : mode === 'flow' ? FLOW_TOOLS : SLA_TOOLS;
  const out = base.map(t => ({ ...t }));
  out[out.length - 1] = { ...out[out.length - 1], cache_control: { type: 'ephemeral' } };
  return out;
}

// Fase 1 — marca o último bloco de conteúdo da última mensagem como cacheável,
// sem mutar o array original (retorna cópia usada só na chamada). Isso é crítico:
// se o cache_control fosse persistido em currentMessages, cada round acumularia
// um breakpoint e estouraria o limite de 4. Aqui há sempre 3: tools, system, tail.
function markLastBlockCacheable(messages) {
  if (messages.length === 0) return messages;
  const cloned = [...messages];
  const last = { ...cloned[cloned.length - 1] };
  const content = Array.isArray(last.content)
    ? [...last.content]
    : [{ type: 'text', text: last.content }];
  content[content.length - 1] = {
    ...content[content.length - 1],
    cache_control: { type: 'ephemeral' },
  };
  last.content = content;
  cloned[cloned.length - 1] = last;
  return cloned;
}

// Fase 2 — capa o resultado de uma tool. Sem isto, um stdout de até 2MB (o
// maxBuffer do bash) voltaria como input em TODOS os rounds seguintes da sessão.
const MAX_TOOL_RESULT = 6000; // chars
function capResult(s) {
  s = String(s);
  if (s.length <= MAX_TOOL_RESULT) return s;
  return s.slice(0, MAX_TOOL_RESULT) +
    `\n\n[OUTPUT TRUNCADO: ${s.length} chars no total. ` +
    `Use um comando/leitura mais específico se precisar do restante.]`;
}

// Fase 2 — apara sessões longas para não inflar o contexto indefinidamente.
// Seguro porque o histórico persistido alterna user/assistant(texto) — os pares
// tool_use/tool_result vivem só no currentMessages transitório, nunca aqui.
// A nota entra como 'assistant' e o tail é ajustado para começar em 'user',
// preservando a alternância exigida pela API.
const MAX_HISTORY = 40;
function trimHistory(messages) {
  if (messages.length <= MAX_HISTORY) return messages;
  const first = messages[0]; // 1ª mensagem do usuário
  let tail = messages.slice(-30);
  if (tail[0].role !== 'user') tail = tail.slice(1);
  const note = { role: 'assistant', content: '[mensagens antigas omitidas para reduzir o contexto]' };
  return [first, note, ...tail];
}

// Fase 3 — índice de docs servidos sob demanda pelo get_doc. Substitui os
// arquivos colados nos system prompts (que passam a listar só estes nomes).
const DOCS = {
  // Catalog
  'excel-skill':     path.join(EXCEL_TO_JSON_DIR, 'excel-to-json-servicenow', 'SKILL.md'),
  'convert-script':  path.join(EXCEL_TO_JSON_DIR, 'convert.js'),
  'catalog-readme':  path.join(SERVICENOW_DIR, 'README.md'),
  'alpar-standards': path.join(SERVICENOW_DIR, 'docs', 'standards', 'alpar-standards.md'),
  'ai-bridge':       path.join(SERVICENOW_DIR, 'docs', 'ai-bridge.md'),
  // SLA
  'sla-process':     path.join(SLM_DIR, 'docs', 'PROCESS.md'),
  'sla-script':      path.join(SLM_DIR, 'src', 'sla.js'),
  // Flow
  'flow-guide':      path.join(FLOW_DIR, 'CLAUDE.md'),
  'flow-sdk':        path.join(FLOW_DIR, 'docs', 'now-sdk-flows.md'),
  'flow-updateset':  path.join(FLOW_DIR, 'docs', 'update-set-generation.md'),
  // Flow — biblioteca de exemplos. Servida sob demanda em vez de um exemplo fixo
  // colado no prompt (que já tinha ficado defasado quando o 2º exemplo surgiu).
  // Ao adicionar um novo .now.ts, registre-o aqui E na lista do PROMPT_FLOW.
  'flow-example-catalog':  path.join(FLOW_DIR, 'src', 'fluent', 'flows', 'catalog-approval-and-task.now.ts'),
  'flow-example-hardware': path.join(FLOW_DIR, 'src', 'fluent', 'flows', 'hardware-approval-and-task.now.ts'),
  'flow-example-basico':   path.join(FLOW_DIR, 'src', 'fluent', 'example.now.ts'),
};

const MAX_DOC = 40000; // teto de segurança; docs conhecidos são <= ~18k chars
function getDoc(name) {
  const p = DOCS[name];
  if (!p) return `Doc "${name}" não existe. Disponíveis: ${Object.keys(DOCS).join(', ')}`;
  const content = readFileContent(p);
  if (content == null) return `ERRO: não foi possível ler o doc "${name}" (${p})`;
  return content.length > MAX_DOC
    ? content.slice(0, MAX_DOC) + `\n\n[DOC TRUNCADO em ${MAX_DOC} de ${content.length} chars — peça um trecho específico]`
    : content;
}

async function executeTool(name, input, credentials) {
  if (name === 'get_doc') return getDoc(input.name);

  // Fase 3 — Update Sets via servicenow-core (in-process, sem shell).
  if (name === 'list_update_sets') {
    try {
      const r = await snCore.updateSet.listActive();
      return JSON.stringify(r, null, 2);
    } catch (e) { return `ERRO: ${e.message}`; }
  }
  if (name === 'create_update_set') {
    try {
      const r = await snCore.updateSet.create({ name: input.name, description: input.description || '' });
      const sys_id = r?.result?.sys_id ?? r?.sys_id;
      return JSON.stringify({ ok: true, sys_id, result: r });
    } catch (e) { return `ERRO: ${e.message}`; }
  }
  if (name === 'set_current_update_set') {
    try {
      const r = await snCore.updateSet.setCurrent(input.sys_id);
      return JSON.stringify(r);
    } catch (e) { return `ERRO: ${e.message}`; }
  }

  // Fase 3 — converte Excel→JSON rodando o convert.js sem shell (execFile, args explícitos).
  if (name === 'convert_excel') {
    try {
      const convertJs = path.join(EXCEL_TO_JSON_DIR, 'convert.js');
      const { stdout } = await execFileP('node', [convertJs, input.input_path, input.output_path], {
        cwd: EXCEL_TO_JSON_DIR, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
      });
      const json = readFileContent(input.output_path);
      return capResult(`Conversão OK → ${input.output_path}\n\n${json ?? stdout}`);
    } catch (e) {
      return `ERRO na conversão: ${e.stderr || e.message}`;
    }
  }

  // Fase 3 — cria os catalog items reaproveitando o createFromJson do repo (7 etapas).
  if (name === 'create_catalog_item') {
    try {
      const { createFromJson } = require(path.join(SERVICENOW_DIR, 'create-catalog-items.js'));
      const results = await createFromJson(input.json_path);
      return JSON.stringify({ ok: true, created: results }, null, 2);
    } catch (e) {
      return `ERRO na criação: ${e.message}`;
    }
  }

  // Fase 3 — cria a SLA Definition reaproveitando o createSLA do repo servicenow-slm.
  // Só o createSLA é usado: o setCurrentUpdateSet de lá tem USER_PREF_SYS_ID fixo e
  // foi substituído pelo snCore.updateSet.setCurrent() (dinâmico) nas tools acima.
  if (name === 'create_sla') {
    try {
      const { createSLA } = require(path.join(SLM_DIR, 'src', 'sla.js'));
      const r = await createSLA({
        name:     input.name,
        type:     input.type,
        target:   input.target,
        table:    input.table,
        duration: input.duration,
        schedule: input.schedule,
        slaSysId: input.sla_sys_id,
      });
      return JSON.stringify({ ok: true, result: r }, null, 2);
    } catch (e) {
      return `ERRO na criação da SLA: ${e.message}`;
    }
  }

  if (name === 'bash') {
    const childEnv = { ...process.env };
    if (credentials.url)      childEnv.SERVICENOW_INSTANCE = credentials.url;
    if (credentials.user)     childEnv.SERVICENOW_USER     = credentials.user;
    if (credentials.password) childEnv.SERVICENOW_PASSWORD = credentials.password;
    console.log(`[bash] ${input.command.slice(0, 150)}`);
    try {
      const output = execSync(input.command, {
        env: childEnv,
        shell: 'cmd.exe',
        timeout: 60000,
        encoding: 'utf-8',
        maxBuffer: 2 * 1024 * 1024,
      });
      console.log(`[bash ok] ${String(output).slice(0, 150)}`);
      return capResult(String(output) || '(sem saída)');
    } catch (err) {
      const msg = (err.stderr || err.stdout || err.message || 'erro desconhecido').toString();
      console.error(`[bash err] ${msg.slice(0, 200)}`);
      return capResult(`ERRO: ${msg}`);
    }
  }

  if (name === 'read_file') {
    try {
      const content = fs.readFileSync(input.path, 'utf-8');
      console.log(`[read_file] ${input.path} (${content.length} chars)`);
      return capResult(content);
    } catch (err) { return `ERRO: ${err.message}`; }
  }

  if (name === 'write_file') {
    try {
      const dir = path.dirname(input.path);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(input.path, input.content, 'utf-8');
      console.log(`[write_file] ${input.path}`);
      return `Arquivo escrito: ${input.path}`;
    } catch (err) { return `ERRO: ${err.message}`; }
  }

  return `Ferramenta desconhecida: ${name}`;
}

// ── Conversations ─────────────────────────────────────────────────────────────
const sessions = {};

function saveConversation(sessionId) {
  const session = sessions[sessionId];
  if (!session || session.messages.length === 0) return;
  const filePath = path.join(CONVERSATIONS_DIR, `${sessionId}.json`);
  fs.writeFileSync(filePath, JSON.stringify(session, null, 2), 'utf-8');
}

function loadConversation(sessionId) {
  const filePath = path.join(CONVERSATIONS_DIR, `${sessionId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function listConversations(mode) {
  return fs.readdirSync(CONVERSATIONS_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(CONVERSATIONS_DIR, f), 'utf-8'));
        return {
          id: data.id,
          title: data.title,
          mode: data.mode || 'catalog',
          updatedAt: data.updatedAt,
          preview: data.messages.find(m => m.role === 'user')?.content?.slice(0, 80) || '',
        };
      } catch { return null; }
    })
    .filter(Boolean)
    .filter(c => !mode || c.mode === mode)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 50);
}

// ── Routes ─────────────────────────────────────────────────────────────────────
app.get('/api/conversations', (req, res) => {
  res.json(listConversations(req.query.mode));
});

app.get('/api/conversations/:id', (req, res) => {
  const data = loadConversation(req.params.id);
  if (!data) return res.status(404).json({ error: 'Não encontrado' });
  sessions[req.params.id] = data;
  res.json(data);
});

app.post('/api/chat', async (req, res) => {
  const { message, sessionId, mode, fileContext, credentials } = req.body;
  if (!message || !sessionId) return res.status(400).json({ error: 'Parâmetros inválidos' });

  const resolvedMode = mode || 'catalog';
  // Uma tarefa = uma mensagem do usuário + todos os rounds que ela dispara.
  const turnId = crypto.randomUUID();

  if (!sessions[sessionId]) {
    sessions[sessionId] = {
      id: sessionId,
      title: message.slice(0, 50),
      mode: resolvedMode,
      messages: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  let fullMessage = message;
  if (fileContext) {
    fullMessage = (message ? message + '\n\n' : '') +
      `[Arquivo: ${fileContext.name}]\n\`\`\`\n${fileContext.content}\n\`\`\``;
  }

  sessions[sessionId].messages.push({ role: 'user', content: fullMessage });
  sessions[sessionId].updatedAt = new Date().toISOString();

  // SSE
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (type, data = {}) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  try {
    const systemPrompt = resolvedMode === 'flow' ? PROMPT_FLOW : resolvedMode === 'sla' ? PROMPT_SLA : PROMPT_CATALOG;
    let currentMessages = trimHistory(sessions[sessionId].messages.map(m => ({ role: m.role, content: m.content })));
    const allTextParts = [];

    for (let round = 0; round < 25; round++) {
      const stream = anthropic.messages.stream({
        model: CLAUDE_MODEL,
        max_tokens: 8096,
        // Fase 1 — system como bloco com breakpoint de cache (é estático desde o boot).
        system: [
          { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } },
        ],
        // Fase 1 — cacheia o prefixo até a última mensagem; a cada round o novo
        // tail é escrito e o prefixo anterior é lido do cache.
        messages: markLastBlockCacheable(currentMessages),
        tools: toolsForMode(resolvedMode),
      });

      stream.on('text', text => send('text', { text }));

      const response = await stream.finalMessage();
      logUsage({
        sessionId,
        turnId,
        mode: resolvedMode,
        model: response.model || CLAUDE_MODEL,
        round,
        stopReason: response.stop_reason,
        usage: response.usage,
      });
      console.log(`[claude] round=${round} stop_reason=${response.stop_reason}`);

      const roundText = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
      if (roundText) allTextParts.push(roundText);

      if (response.stop_reason === 'end_turn') break;

      if (response.stop_reason === 'tool_use') {
        currentMessages.push({ role: 'assistant', content: response.content });
        const toolResults = [];
        for (const block of response.content.filter(b => b.type === 'tool_use')) {
          send('tool', { name: block.name, hint: String(block.input.command || block.input.path || block.input.name || block.input.sys_id || '').slice(0, 80) });
          const result = await executeTool(block.name, block.input, credentials || {});
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: result });
        }
        currentMessages.push({ role: 'user', content: toolResults });
      } else {
        break;
      }
    }

    const fullReply = allTextParts.join('\n\n').trim() || '(sem resposta)';
    sessions[sessionId].messages.push({ role: 'assistant', content: fullReply });
    sessions[sessionId].updatedAt = new Date().toISOString();
    saveConversation(sessionId);
    send('done', {});
  } catch (err) {
    console.error(err);
    send('error', { message: err.message });
  }

  res.end();
});

app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado' });

  const destDir  = req.body.destDir || EXCEL_TO_JSON_DIR;
  const destName = req.file.originalname;
  const destPath = path.join(destDir, destName);
  const outPath  = destPath.replace(/\.xlsx$/i, '.json');

  try {
    fs.copyFileSync(req.file.path, destPath);
    fs.unlinkSync(req.file.path);
    res.json({ name: destName, inputPath: destPath, outputPath: outPath });
  } catch (err) {
    console.error(err);
    try { fs.unlinkSync(req.file.path); } catch {}
    res.status(500).json({ error: 'Erro ao salvar o arquivo.' });
  }
});

app.delete('/api/conversations/:id', (req, res) => {
  delete sessions[req.params.id];
  const filePath = path.join(CONVERSATIONS_DIR, `${req.params.id}.json`);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`\nAlpar Agent rodando em http://localhost:${PORT}`);
  console.log(`  Catalog: ${EXCEL_TO_JSON_DIR} + ${SERVICENOW_DIR}`);
  console.log(`  Flow:    ${FLOW_DIR}`);
  console.log(`  SLA:     ${SLM_DIR}\n`);
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ Porta ${PORT} já está em uso. Feche o outro processo e tente novamente.\n`);
  } else {
    console.error('\n❌ Erro ao iniciar servidor:', err.message, '\n');
  }
  process.exit(1);
});
