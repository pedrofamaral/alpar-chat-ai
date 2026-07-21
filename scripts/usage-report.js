#!/usr/bin/env node
// ── usage-report (Fase 0) ─────────────────────────────────────────────────────
// Duas visões sobre usage-logs/usage.jsonl:
//   1. por dia + modo + modelo — tokens, % lido de cache, custo estimado
//   2. por tarefa (turnId)     — rounds, chamadas, tokens, e tarefas anômalas
// Uso: npm run usage-report
'use strict';

const fs = require('fs');
const path = require('path');

const USAGE_FILE = path.join(__dirname, '..', 'usage-logs', 'usage.jsonl');

// Precisa espelhar o teto do loop em server.js (`for (let round = 0; round < 25;`).
// Se mudar lá, mudar aqui — é o que detecta tarefa estourando o limite.
const MAX_ROUNDS = 25;

// ── Tabela de preço por modelo (USD por 1M de tokens) ─────────────────────────
// Casada por PREFIXO: a API devolve snapshot concreto (claude-sonnet-5-20250929),
// não o alias. Chave mais longa que casar vence.
// ATENÇÃO: confira em https://platform.claude.com/docs antes de tratar como verdade.
const PRICING = {
  // Sonnet 5: preço introdutório até 2026-08-31. Padrão depois: 3.00 / 15.00.
  'claude-sonnet-5': { in: 2.0, out: 10.0 },
  'claude-haiku-4-5': { in: 1.0, out: 5.0 },
  'claude-opus-4-8': { in: 5.0, out: 25.0 },
};

// Multiplicadores de cache (oficiais): write 5min = 1.25x input, read = 0.1x input.
const CACHE_WRITE_MULT = 1.25;
const CACHE_READ_MULT = 0.1;

function priceFor(model) {
  if (!model) return null;
  const keys = Object.keys(PRICING)
    .filter(k => model.startsWith(k))
    .sort((a, b) => b.length - a.length);
  return keys.length ? PRICING[keys[0]] : null;
}

function cost(row) {
  const p = priceFor(row.model);
  if (!p) return null; // modelo fora da tabela: não inventa número
  return (
    (row.input_tokens / 1e6) * p.in +
    (row.cache_creation_input_tokens / 1e6) * p.in * CACHE_WRITE_MULT +
    (row.cache_read_input_tokens / 1e6) * p.in * CACHE_READ_MULT +
    (row.output_tokens / 1e6) * p.out
  );
}

function emptyRow(extra = {}) {
  return {
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    ...extra,
  };
}

function add(t, e) {
  t.calls += 1;
  t.input_tokens += e.input_tokens || 0;
  t.output_tokens += e.output_tokens || 0;
  t.cache_creation_input_tokens += e.cache_creation_input_tokens || 0;
  t.cache_read_input_tokens += e.cache_read_input_tokens || 0;
}

// % do input servido pelo cache = read / (input + write + read)
function cachePct(r) {
  const total = r.input_tokens + r.cache_creation_input_tokens + r.cache_read_input_tokens;
  return total === 0 ? 0 : (r.cache_read_input_tokens / total) * 100;
}

const fmt = n => Number(n).toLocaleString('pt-BR');
const money = c => (c === null ? '     n/d' : c.toFixed(4).padStart(8));

// Classifica como a tarefa TERMINOU.
// Cuidado: uma tarefa que estoura o teto de rounds termina com stop_reason
// 'tool_use' em TODOS os rounds (o for acaba, o modelo queria mais uma tool).
// Filtrar por "stop_reason != end_turn/tool_use" NÃO detecta esse caso — por isso
// o teto é detectado por contagem de rounds, não por stop_reason.
function classify(task) {
  if (task.rounds >= MAX_ROUNDS && task.lastStop === 'tool_use') return 'TETO_ROUNDS';
  if (task.lastStop === 'end_turn') return 'ok';
  if (task.lastStop === 'tool_use') return 'INCOMPLETA'; // parou sem end_turn e sem bater o teto
  return String(task.lastStop || 'desconhecido').toUpperCase(); // max_tokens, refusal, ...
}

function main() {
  if (!fs.existsSync(USAGE_FILE)) {
    console.error(`Nenhum log encontrado em ${USAGE_FILE}`);
    console.error('Rode uma conversa no chat primeiro para gerar dados.');
    process.exit(1);
  }

  const lines = fs.readFileSync(USAGE_FILE, 'utf-8').split('\n').filter(Boolean);

  const byDay = new Map(); // "dia | modo | modelo"
  const byTask = new Map(); // turnId
  let parseErrors = 0;
  const unknownModels = new Set();

  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      parseErrors += 1;
      continue;
    }

    const day = (e.timestamp || '').slice(0, 10) || '????-??-??';
    const model = e.model || 'desconhecido';
    if (!priceFor(model)) unknownModels.add(model);

    const dayKey = `${day} | ${e.mode || 'unknown'} | ${model}`;
    if (!byDay.has(dayKey)) byDay.set(dayKey, emptyRow({ model }));
    add(byDay.get(dayKey), e);

    const turnId = e.turnId || '(sem turnId)';
    if (!byTask.has(turnId)) {
      byTask.set(turnId, emptyRow({ model, mode: e.mode, rounds: 0, lastStop: null, lastRound: -1 }));
    }
    const task = byTask.get(turnId);
    add(task, e);
    task.rounds = Math.max(task.rounds, (e.round || 0) + 1);
    // stop_reason da tarefa = o do MAIOR round visto (o último a rodar)
    if ((e.round || 0) >= task.lastRound) {
      task.lastRound = e.round || 0;
      task.lastStop = e.stop_reason;
    }
  }

  // ── Visão 1: dia + modo + modelo ────────────────────────────────────────────
  console.log('');
  console.log('═'.repeat(100));
  console.log('  1) POR DIA + MODO + MODELO');
  console.log('═'.repeat(100));
  console.log(
    'Dia | Modo | Modelo'.padEnd(46) +
      'Cham'.padStart(5) +
      'Input'.padStart(10) +
      'C.write'.padStart(9) +
      'C.read'.padStart(9) +
      'Output'.padStart(9) +
      '%cache'.padStart(7) +
      'US$'.padStart(9)
  );
  console.log('─'.repeat(100));

  const total = emptyRow();
  let totalCost = 0;
  let costComplete = true;

  for (const key of [...byDay.keys()].sort()) {
    const r = byDay.get(key);
    const c = cost(r);
    if (c === null) costComplete = false;
    else totalCost += c;
    add(total, { ...r, calls: 0 });
    total.calls += r.calls;
    console.log(
      key.slice(0, 45).padEnd(46) +
        String(r.calls).padStart(5) +
        fmt(r.input_tokens).padStart(10) +
        fmt(r.cache_creation_input_tokens).padStart(9) +
        fmt(r.cache_read_input_tokens).padStart(9) +
        fmt(r.output_tokens).padStart(9) +
        (cachePct(r).toFixed(1) + '%').padStart(7) +
        money(c)
    );
  }

  console.log('─'.repeat(100));
  console.log(
    'TOTAL'.padEnd(46) +
      String(total.calls).padStart(5) +
      fmt(total.input_tokens).padStart(10) +
      fmt(total.cache_creation_input_tokens).padStart(9) +
      fmt(total.cache_read_input_tokens).padStart(9) +
      fmt(total.output_tokens).padStart(9) +
      (cachePct(total).toFixed(1) + '%').padStart(7) +
      (costComplete ? totalCost.toFixed(4).padStart(9) : '  parcial')
  );

  // ── Visão 2: por tarefa ─────────────────────────────────────────────────────
  console.log('');
  console.log('═'.repeat(100));
  console.log('  2) POR TAREFA (turnId) — uma mensagem do usuário + todos os seus rounds');
  console.log('═'.repeat(100));
  console.log(
    'turnId'.padEnd(38) +
      'Modo'.padEnd(9) +
      'Rounds'.padStart(7) +
      'Cham'.padStart(5) +
      'Input'.padStart(10) +
      'C.read'.padStart(9) +
      'Output'.padStart(9) +
      '  Status'
  );
  console.log('─'.repeat(100));

  const statusCount = {};
  for (const [turnId, t] of byTask) {
    const status = classify(t);
    statusCount[status] = (statusCount[status] || 0) + 1;
    console.log(
      turnId.slice(0, 36).padEnd(38) +
        String(t.mode || '-').padEnd(9) +
        String(t.rounds).padStart(7) +
        String(t.calls).padStart(5) +
        fmt(t.input_tokens).padStart(10) +
        fmt(t.cache_read_input_tokens).padStart(9) +
        fmt(t.output_tokens).padStart(9) +
        '  ' + status
    );
  }

  console.log('─'.repeat(100));
  const tasks = byTask.size;
  const roundsAvg = tasks ? [...byTask.values()].reduce((s, t) => s + t.rounds, 0) / tasks : 0;
  console.log(`  Tarefas: ${tasks}   |   Média de rounds/tarefa: ${roundsAvg.toFixed(2)}`);
  const anomalies = Object.entries(statusCount).filter(([s]) => s !== 'ok');
  if (anomalies.length) {
    console.log('  Tarefas anômalas: ' + anomalies.map(([s, n]) => `${s}=${n}`).join('  '));
  } else {
    console.log('  Tarefas anômalas: nenhuma');
  }
  console.log('═'.repeat(100));

  if (unknownModels.size) {
    console.log(`  ⚠ Modelo(s) fora da tabela de preço (custo n/d): ${[...unknownModels].join(', ')}`);
    console.log('    Adicione em PRICING no topo deste script.');
  }
  if (parseErrors) console.log(`  (${parseErrors} linha(s) inválida(s) ignorada(s))`);
  console.log('');
}

main();
