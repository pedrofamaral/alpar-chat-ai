const express = require('express');
const { execSync } = require('child_process');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');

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
if (!fs.existsSync(CONVERSATIONS_DIR)) fs.mkdirSync(CONVERSATIONS_DIR);
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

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

// Catalog Item assets
const excelToJsonTree  = readDirTree(EXCEL_TO_JSON_DIR);
const servicenowTree   = readDirTree(SERVICENOW_DIR);
const convertJsContent = readFileContent(path.join(EXCEL_TO_JSON_DIR, 'convert.js')) || '';
const skillMdContent   = readFileContent(path.join(EXCEL_TO_JSON_DIR, 'excel-to-json-servicenow', 'SKILL.md')) || '';
const servicenowReadme = readFileContent(path.join(SERVICENOW_DIR, 'README.md')) || '';

// Flow assets
const flowTree           = readDirTree(FLOW_DIR);
const flowClaude         = readFileContent(path.join(FLOW_DIR, 'CLAUDE.md')) || '';
const flowSdkGuide       = readFileContent(path.join(FLOW_DIR, 'docs', 'now-sdk-flows.md')) || '';
const flowUpdateSetGuide = readFileContent(path.join(FLOW_DIR, 'docs', 'update-set-generation.md')) || '';
const flowExampleTs      = readFileContent(path.join(FLOW_DIR, 'src', 'fluent', 'flows', 'catalog-approval-and-task.now.ts')) || '';

// SLA assets
const slmTree      = readDirTree(SLM_DIR);
const slmProcess   = readFileContent(path.join(SLM_DIR, 'docs', 'PROCESS.md')) || '';
const slmApiClient = readFileContent(path.join(SLM_DIR, 'utils', 'api-client.js')) || '';
const slmSlaJs     = readFileContent(path.join(SLM_DIR, 'src', 'sla.js')) || '';

// ── System prompts (um por modo) ──────────────────────────────────────────────
const PROMPT_CATALOG = `Você é o Alpar Agent, assistente especializado da equipe Alpar para automação de Catalog Items no ServiceNow. Responda sempre em português.

Você executa as tarefas diretamente — não apenas orienta. CONTEXTO RESTRITO: você só conhece e executa o fluxo de Catalog Item. Não misture com outros processos.

═══════════════════════════════════════════
PROJETO 1 — Excel → JSON
Caminho: ${EXCEL_TO_JSON_DIR}
Objetivo: Ler um arquivo Excel no formato de preenchimento de Catalog Items e gerar o JSON estruturado para o ServiceNow.

Estrutura de arquivos:
${excelToJsonTree}

Script principal (convert.js):
\`\`\`javascript
${convertJsContent.slice(0, 3000)}
\`\`\`

Instruções (SKILL.md):
${skillMdContent}

Como executar a conversão:
  node "${path.join(EXCEL_TO_JSON_DIR, 'convert.js')}" "<caminho_excel>" "<caminho_saida.json>"

═══════════════════════════════════════════
PROJETO 2 — JSON → ServiceNow Catalog
Caminho: ${SERVICENOW_DIR}
Objetivo: Ler o JSON gerado e criar os itens de catálogo no ServiceNow via AI Bridge REST API.

Estrutura de arquivos:
${servicenowTree}

README:
${servicenowReadme}

═══════════════════════════════════════════
FLUXO COMPLETO DE CATALOG ITEM:

ETAPA 1 — Excel → JSON:
1. O usuário faz upload de um .xlsx
2. Você executa: node convert.js <entrada.xlsx> <saida.json>
3. Exibe o JSON gerado e confirma o caminho do arquivo salvo

ETAPA 2 — JSON → ServiceNow:

⚠️ REGRA ABSOLUTA — UPDATE SET (NUNCA PULE ESTA ETAPA):
Antes de criar QUALQUER artefato no ServiceNow, você DEVE obrigatoriamente executar estes passos na ordem:

  PASSO A — Listar Update Sets ativos:
    cd "${SERVICENOW_DIR}" && node -e "require('dotenv').config(); const us = require('./src/update-set/update-set'); us.listActive().then(r => console.log(JSON.stringify(r, null, 2))).catch(console.error)"

  PASSO B — Apresentar a lista ao usuário e perguntar qual usar ou se quer criar um novo.

  PASSO C — Se criar novo:
    cd "${SERVICENOW_DIR}" && node -e "require('dotenv').config(); const us = require('./src/update-set/update-set'); us.create({ name: 'NOME_AQUI' }).then(r => console.log(JSON.stringify(r, null, 2))).catch(console.error)"

  PASSO D — OBRIGATÓRIO: Setar o Update Set como corrente via API:
    cd "${SERVICENOW_DIR}" && node -e "require('dotenv').config(); const us = require('./src/update-set/update-set'); us.setCurrent('SYS_ID_AQUI').then(r => console.log('Update Set definido como corrente:', JSON.stringify(r))).catch(console.error)"

  PASSO E — Confirmar com o usuário: "Update Set '[nome]' definido como corrente. Posso prosseguir?"

  PASSO F — SOMENTE após confirmação, criar os itens.

❌ NUNCA use o Default Update Set.
❌ NUNCA crie itens sem antes executar setCurrent() com o sys_id correto.
❌ NUNCA pule a etapa de Update Set mesmo que o usuário peça para ir direto.

Após confirmar o Update Set:
1. O usuário confirma o JSON (gerado na etapa 1 ou fornecido manualmente)
2. Você narra cada passo da criação em tempo real no chat
3. Reporta o resultado final (sys_ids criados, erros, etc.)

Você tem permissão para executar comandos no sistema, ler e escrever arquivos nesses projetos.
`;

const PROMPT_FLOW = `Você é o Alpar Agent, assistente especializado da equipe Alpar para criação de ServiceNow Flows. Responda sempre em português.

Você cria flows no ServiceNow via código TypeScript (Fluent DSL) usando o now-sdk. CONTEXTO RESTRITO: você só conhece e executa o fluxo de criação de flows. Não misture com outros processos.

═══════════════════════════════════════════
PROJETO — Flow Creator (TypeScript → XML)
Caminho: ${FLOW_DIR}
Objetivo: Criar ServiceNow Flows a partir de uma conversa, gerando um arquivo XML pronto para importar via Update Set.

Estrutura de arquivos:
${flowTree}

CLAUDE.md:
${flowClaude}

Guia do SDK (now-sdk-flows.md):
${flowSdkGuide}

Guia de geração do Update Set XML (update-set-generation.md):
${flowUpdateSetGuide}

Exemplo de Flow existente (catalog-approval-and-task.now.ts):
\`\`\`typescript
${flowExampleTs}
\`\`\`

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

5. EMPACOTAR
   cd "${FLOW_DIR}" && npm run pack

6. GERAR O UPDATE SET XML
   Execute o script PowerShell de docs/update-set-generation.md adaptando:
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

Script principal (src/sla.js):
\`\`\`javascript
${slmSlaJs}
\`\`\`

API Client (utils/api-client.js):
\`\`\`javascript
${slmApiClient.slice(0, 2000)}
\`\`\`

Documentação do processo (PROCESS.md):
${slmProcess}

═══════════════════════════════════════════
FLUXO COMPLETO DE SLA DEFINITION:

ETAPA 1 — UPDATE SET (OBRIGATÓRIO ANTES DE QUALQUER CRIAÇÃO):

Antes de criar qualquer SLA Definition, pergunte ao usuário se quer:
  A) Criar um Update Set novo
  B) Usar um Update Set existente

Se "usar existente":
  1. Perguntar o nome
  2. Buscar:
     cd "${SLM_DIR}" && node -e "require('dotenv').config(); const api = require('./utils/api-client'); api.get('sys_update_set', { sysparm_query: 'name=NOME_AQUI^state=in progress', sysparm_fields: 'sys_id,name,state' }).then(r => console.log(JSON.stringify(r))).catch(console.error)"
  3. Se 0 resultados → avisar que não existe
  4. Se 2+ → listar e pedir o sys_id específico
  5. Se 1 e state != "in progress" → avisar que não pode ser usado
  6. Se 1 e state == "in progress" → seguir para setCurrent

Se "criar novo":
  1. Perguntar o nome
  2. Criar:
     cd "${SLM_DIR}" && node -e "require('dotenv').config(); const api = require('./utils/api-client'); api.create('sys_update_set', { name: 'NOME_AQUI', state: 'in progress', description: 'Update set para criação de SLA Definitions via automação SLM' }).then(r => console.log(JSON.stringify(r))).catch(console.error)"

OBRIGATÓRIO — Setar Update Set como corrente (sys_id da preferência do alpar.ai: da3a88d483dd07d0b1a852e0deaad351):
  cd "${SLM_DIR}" && node -e "require('dotenv').config(); const {setCurrentUpdateSet} = require('./src/sla'); setCurrentUpdateSet('SYS_ID_AQUI').then(r => console.log('Update Set corrente definido:', JSON.stringify(r))).catch(console.error)"

Confirmar com o usuário antes de prosseguir.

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
  Mostre uma tabela com TODOS os campos que serão gravados (incluindo campos fixos e condições calculadas) e aguarde confirmação explícita.

CRIAÇÃO:
  Usar a função createSLA do src/sla.js:
  cd "${SLM_DIR}" && node -e "
  require('dotenv').config();
  const { createSLA } = require('./src/sla');
  createSLA({
    name: 'NOME',
    type: 'SLA',
    target: 'response',
    table: 'incident',
    duration: 'HH:MM:SS',
    schedule: '24x7',
    slaSysId: 'SYS_ID'
  }).then(r => console.log(JSON.stringify(r, null, 2))).catch(console.error)"

SCHEDULES disponíveis:
  - 24x7       → sys_id: 38fa64edc0a8016400f4a5724b0434b8
  - 8x5         → sys_id: 08fcd0830a0a0b2600079f56b1adb9ae
  - 8x5_feriados → sys_id: 090eecae0a0a0b260077e1dfa71da828

CAMPOS FIXOS (sempre aplicados, nunca perguntar):
  - flow: 828f267973333300e289235f04f6a7a3
  - enable_logging: false
  - active: true
  - schedule_source: sla_definition
  - timezone_source: task.caller_id.time_zone
  - when_to_cancel: on_condition
  - when_to_resume: on_condition
  - reset_action: cancel
  - retroactive: true se type == SLA, senão false
  - set_start_to: sys_created_on (SOMENTE se retroactive == true)

CONVERSÃO DE DURAÇÃO (HH:MM:SS → glide_duration):
  Usar a função toGlideDuration do src/sla.js
  Exemplos: 01:00:00 → 1970-01-01 01:00:00 | 30:00:00 → 1970-01-02 06:00:00

CONDIÇÕES CSDM (usando [SYS_ID] = sla_sys_id):
  incident:
    start_condition: service_offering.sla=[SYS_ID]^state=1^ORstate=2^EQ
    pause_condition: state=3^ORstate=6^EQ
    resume_condition: state=1^ORstate=2^EQ
    stop_condition: state=7^EQ
    cancel_condition: state=8^EQ

  sc_req_item:
    start_condition: service_offering.sla=[SYS_ID]^state=1^ORstate=2^EQ
    pause_condition: state=-5^EQ
    resume_condition: state=1^ORstate=2^EQ
    stop_condition: stateIN3,4,7^EQ
    cancel_condition: (não enviar — deixar em branco)

❌ NUNCA crie SLAs sem antes definir o Update Set corrente.
❌ NUNCA misture este processo com Catalog Items ou Flow Creator.
❌ NUNCA invente condições para tabelas além de incident e sc_req_item.
`;

// ── Tool definitions ──────────────────────────────────────────────────────────
const AGENT_TOOLS = [
  {
    name: 'bash',
    description: 'Execute a shell command and return its output. Use for running Node.js scripts, npm commands, and any shell operations.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to execute' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: 'Read the content of a file on disk.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file on disk, creating directories as needed.',
    input_schema: {
      type: 'object',
      properties: {
        path:    { type: 'string', description: 'Absolute path to the file' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
  },
];

function executeTool(name, input, credentials) {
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
      return String(output) || '(sem saída)';
    } catch (err) {
      const msg = (err.stderr || err.stdout || err.message || 'erro desconhecido').toString();
      console.error(`[bash err] ${msg.slice(0, 200)}`);
      return `ERRO: ${msg}`;
    }
  }

  if (name === 'read_file') {
    try {
      const content = fs.readFileSync(input.path, 'utf-8');
      console.log(`[read_file] ${input.path} (${content.length} chars)`);
      return content;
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

// ── Claude SDK call ───────────────────────────────────────────────────────────
async function callClaude(messages, mode, credentials = {}) {
  const systemPrompt = mode === 'flow' ? PROMPT_FLOW : mode === 'sla' ? PROMPT_SLA : PROMPT_CATALOG;

  const apiMessages = messages.map(m => ({ role: m.role, content: m.content }));
  let currentMessages = [...apiMessages];
  const allTextParts = [];

  for (let round = 0; round < 25; round++) {
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 8096,
      system: systemPrompt,
      messages: currentMessages,
      tools: AGENT_TOOLS,
    });

    console.log(`[claude] round=${round} stop_reason=${response.stop_reason}`);

    // Capture any text blocks in this round
    const roundText = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
      .trim();
    if (roundText) allTextParts.push(roundText);

    if (response.stop_reason === 'end_turn') {
      return allTextParts.join('\n\n') || '(sem resposta)';
    }

    if (response.stop_reason === 'tool_use') {
      currentMessages.push({ role: 'assistant', content: response.content });

      const toolResults = response.content
        .filter(b => b.type === 'tool_use')
        .map(b => ({
          type: 'tool_result',
          tool_use_id: b.id,
          content: executeTool(b.name, b.input, credentials),
        }));

      currentMessages.push({ role: 'user', content: toolResults });
    } else {
      return allTextParts.join('\n\n') || '(resposta interrompida)';
    }
  }

  return allTextParts.join('\n\n') || '(limite de rounds atingido)';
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
    let currentMessages = sessions[sessionId].messages.map(m => ({ role: m.role, content: m.content }));
    const allTextParts = [];

    for (let round = 0; round < 25; round++) {
      const stream = anthropic.messages.stream({
        model: CLAUDE_MODEL,
        max_tokens: 8096,
        system: systemPrompt,
        messages: currentMessages,
        tools: AGENT_TOOLS,
      });

      stream.on('text', text => send('text', { text }));

      const response = await stream.finalMessage();
      console.log(`[claude] round=${round} stop_reason=${response.stop_reason}`);

      const roundText = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
      if (roundText) allTextParts.push(roundText);

      if (response.stop_reason === 'end_turn') break;

      if (response.stop_reason === 'tool_use') {
        currentMessages.push({ role: 'assistant', content: response.content });
        const toolResults = [];
        for (const block of response.content.filter(b => b.type === 'tool_use')) {
          send('tool', { name: block.name, hint: (block.input.command || block.input.path || '').slice(0, 80) });
          const result = executeTool(block.name, block.input, credentials || {});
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
