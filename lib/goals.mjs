import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Kept self-contained: the SSH worker ships goals.mjs to the remote host without ./settings.mjs.
function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function writeAtomicFile(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.agy-goals-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, content, 'utf8');
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (err) {
        if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
  } finally {
    try { unlinkSync(tempPath); } catch {}
  }
}

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const VALID_STATUSES = new Set(['active', 'paused', 'completed', 'cleared']);
const ABNORMAL_TERMINATION_REASONS = new Set([1, 2, 3, 6, 11]);
const TERMINAL_TERMINATION_REASONS = new Set([1, 2, 3, 4, 6, 8, 9, 10, 11]);
const HEALTHY_EXECUTION_REASONS = new Set([4, 7, 8, 9, 10, 12]);
export const GOAL_GUARDRAIL_IDS = Object.freeze(['run_tests', 'minimal_diff', 'no_new_deps', 'final_summary']);
const VALID_GUARDRAILS = new Set(GOAL_GUARDRAIL_IDS);
const SLASH_GOAL_RE = /^\/goal(?=$|[^A-Za-z0-9_-])/i;
const GOAL_APPENDIX_RE = /\n\n---\n\[(?:Pasted text #\d+|Document:)[\s\S]*$/;
const GOAL_COMPLETE_MARKER = '<!-- GOAL_COMPLETE -->';
const GOAL_CANCELLED_MARKER = '<!-- GOAL_CANCELLED -->';

function extractUserRequestText(content) {
  const raw = String(content || '');
  const full = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (full) return full[1].trim();
  const open = raw.match(/<USER_REQUEST>([\s\S]*)$/);
  if (!open) return raw.trim();
  // Truncated transcript.jsonl can drop </USER_REQUEST> and /goal metadata from the middle,
  // leaving "<truncated N bytes>... </ADDITIONAL_METADATA>" at the tail.
  return open[1]
    .replace(/\n?<ADDITIONAL_METADATA>[\s\S]*$/, '')
    .replace(/\n?<USER_SETTINGS_CHANGE>[\s\S]*$/, '')
    .replace(/<truncated \d+ bytes>[\s\S]*$/, '…')
    .trim();
}

function stripCodeFromReply(text) {
  // Strip closed fenced code blocks and inline code spans so discussing markers in prose/code never ends a goal.
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)/gm, '')
    .replace(/(`+)[^\n]*?\1/g, '');
}

function normalizeGoalText(raw) {
  return String(raw || '').replace(/\r\n/g, '\n')
    .replace(SLASH_GOAL_RE, '')
    // Keep [Pasted text #N] and [Document #N: ...] refs but drop appended paste/document bodies
    // (the transcript log truncates those), hidden tail-context mentions, and truncation markers.
    .replace(GOAL_APPENDIX_RE, '').replace(/@\[\]\(\)/g, '').replace(/<truncated \d+ bytes>/g, '…')
    .trim().slice(0, 8000);
}

export function normalizeGoalChecklist(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < raw.length && out.length < 20; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) continue;
    let id = typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(item.id) ? item.id : `chk-${out.length + 1}`;
    while (seenIds.has(id)) id = `${id}-${out.length + 1}`;
    seenIds.add(id);
    out.push({ id, text, done: Boolean(item.done) });
  }
  return out;
}

export function normalizeGoalGuardrails(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const id of raw) {
    if (typeof id === 'string' && VALID_GUARDRAILS.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

export function extractTranscriptGoal(steps = [], database = null) {
  if (!Array.isArray(steps) || !steps.length) return null;
  let current = null;
  let latestMarker = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const stepIndex = Number.isInteger(step.step_index) ? step.step_index : i;
    const timing = database?.times?.get?.(step.step_index);
    const stepMs = timing?.createdMs ?? (step.created_at ? Date.parse(step.created_at) : null);

    if (step.type === 'USER_INPUT') {
      const content = typeof step.content === 'string' ? step.content : '';
      if (/^Error: The stream was interrupted/i.test(content)) continue;
      const userReq = extractUserRequestText(content);
      const hasSlashGoal = SLASH_GOAL_RE.test(userReq) || content.includes('/goal is a [Slash Command]:');
      if (hasSlashGoal) {
        const text = normalizeGoalText(userReq) || '目标任务';
        current = {
          text,
          status: 'active',
          stepIndex,
          startedAtMs: Number.isFinite(stepMs) ? stepMs : null,
          updatedAtMs: Number.isFinite(stepMs) ? stepMs : null,
          completedStepIndex: null
        };
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const reply = stripCodeFromReply(typeof step.content === 'string' ? step.content : '');
      if (reply.includes(GOAL_COMPLETE_MARKER)) {
        latestMarker = { status: 'completed', stepIndex };
        if (current) {
          current.status = 'completed';
          current.completedStepIndex = stepIndex;
        }
      } else if (reply.includes(GOAL_CANCELLED_MARKER)) {
        latestMarker = { status: 'cleared', stepIndex };
        if (current) {
          current.status = 'cleared';
          current.completedStepIndex = stepIndex;
        }
      }
    }
  }
  if (current) return current;
  if (latestMarker) {
    return {
      text: '',
      status: latestMarker.status,
      stepIndex: -1,
      startedAtMs: null,
      updatedAtMs: null,
      completedStepIndex: latestMarker.stepIndex,
      markerOnly: true
    };
  }
  return null;
}

export function resolveConversationGoal(transcriptGoal, storedEntry) {
  const tx = transcriptGoal && typeof transcriptGoal === 'object' ? transcriptGoal : null;
  const saved = storedEntry && typeof storedEntry === 'object' ? storedEntry : null;

  if (saved) {
    const txStep = Number.isInteger(tx?.stepIndex) ? tx.stepIndex : -1;
    const savedStep = Number.isInteger(saved.sourceStepIndex) ? saved.sourceStepIndex : -1;
    const txReplacedSameStep = Boolean(
      tx && !tx.markerOnly && txStep >= 0 && txStep === savedStep
      && Number.isFinite(tx.startedAtMs) && Number.isFinite(saved.sourceStartedAtMs)
      && tx.startedAtMs > saved.sourceStartedAtMs + 500
    );
    if (tx && !tx.markerOnly && (txStep > savedStep || txReplacedSameStep)) {
      if (tx.status !== 'active') return null;
      return {
        text: tx.text,
        status: 'active',
        startedAtMs: tx.startedAtMs || Date.now(),
        updatedAtMs: tx.updatedAtMs || tx.startedAtMs || Date.now(),
        sourceStartedAtMs: Number.isFinite(tx.startedAtMs) ? tx.startedAtMs : null,
        stepIndex: txStep,
        activeAfterStepIndex: txStep - 1,
        checklist: [],
        guardrails: [],
        custom: false
      };
    }
    if (saved.status === 'cleared' || saved.status === 'completed') {
      return saved.status === 'cleared' ? { status: 'cleared', clearedNative: Boolean(tx && !tx.markerOnly && tx.status === 'active'), text: '' } : null;
    }
    const stepFloor = Math.max(saved.editedAfterStepIndex ?? -1, saved.activeAfterStepIndex ?? -1);
    if (tx?.status === 'completed' && Number.isInteger(tx.completedStepIndex) && tx.completedStepIndex > stepFloor) {
      return null;
    }
    if (saved.status === 'active' && tx?.status === 'cleared' && Number.isInteger(tx.completedStepIndex) && tx.completedStepIndex > stepFloor) {
      return null;
    }
    const baseStart = saved.startedAtMs || tx?.startedAtMs || saved.updatedAtMs || Date.now();
    const rawPausedMs = saved.pausedElapsedMs != null ? Number(saved.pausedElapsedMs) : NaN;
    const pausedAccum = Number.isFinite(rawPausedMs) && rawPausedMs >= 0 ? rawPausedMs : null;
    const stepIndex = Math.max(txStep, savedStep);
    const defaultActiveAfter = stepIndex >= 0 ? stepIndex - 1 : -1;
    const activeAfterStepIndex = Number.isInteger(saved.activeAfterStepIndex) && saved.activeAfterStepIndex >= defaultActiveAfter
      ? saved.activeAfterStepIndex
      : defaultActiveAfter;
    const isPaused = saved.status === 'paused';
    const sourceStartedAtMs = Number.isFinite(saved.sourceStartedAtMs)
      ? saved.sourceStartedAtMs
      : (!tx?.markerOnly && Number.isFinite(tx?.startedAtMs) ? tx.startedAtMs : null);
    return {
      text: saved.text,
      status: isPaused ? 'paused' : 'active',
      startedAtMs: baseStart,
      updatedAtMs: saved.updatedAtMs || baseStart,
      pausedElapsedMs: isPaused ? pausedAccum : null,
      ...(isPaused ? { pausedNative: Boolean(tx && !tx.markerOnly && tx.status === 'active') } : {}),
      sourceStartedAtMs,
      stepIndex,
      activeAfterStepIndex,
      checklist: normalizeGoalChecklist(saved.checklist),
      guardrails: normalizeGoalGuardrails(saved.guardrails),
      custom: true
    };
  }

  if (tx && !tx.markerOnly && tx.status === 'active') {
    const ts = tx.startedAtMs || Date.now();
    return {
      text: tx.text,
      status: 'active',
      startedAtMs: ts,
      updatedAtMs: tx.updatedAtMs || ts,
      pausedElapsedMs: null,
      sourceStartedAtMs: Number.isFinite(tx.startedAtMs) ? tx.startedAtMs : null,
      stepIndex: tx.stepIndex,
      activeAfterStepIndex: Number.isInteger(tx.stepIndex) ? tx.stepIndex - 1 : -1,
      checklist: [],
      guardrails: [],
      custom: false
    };
  }
  return null;
}

function isExecutionActive(execution) {
  if (!execution || typeof execution !== 'object') return false;
  if (execution.status === 2 || execution.status === 3 || execution.status === 4) return true;
  if (execution.terminationReason === 7 || execution.terminationReason === 12) return true;
  if (execution.notFullyIdle === true || execution.hasRunningSubagents === true) return true;
  if (Array.isArray(execution.activeSubagents) && execution.activeSubagents.length > 0) return true;
  if ((execution.waitingStepsCount || 0) > 0 || execution.live?.waiting === true) return true;
  if (!TERMINAL_TERMINATION_REASONS.has(execution.terminationReason) &&
      (((execution.backgroundTaskCount || 0) > 0 && execution.notFullyIdle !== false) || execution.live?.inFlightStep === true)) {
    return true;
  }
  return false;
}

export function findGoalInterruption(goal, { turns = [], executions = [], execution = null, conversationId = '' } = {}) {
  if (!goal || goal.status !== 'active') return null;
  const threshold = Number.isInteger(goal.activeAfterStepIndex)
    ? goal.activeAfterStepIndex
    : (Number.isInteger(goal.stepIndex) ? goal.stepIndex - 1 : -1);
  const matchedExecution = execution && (!conversationId || !execution.conversationId || execution.conversationId === conversationId)
    ? execution
    : null;
  const execExplicitCancel = Boolean(matchedExecution && matchedExecution.status === 1 && matchedExecution.terminationReason === 2);
  const execExplicitError = Boolean(
    matchedExecution && matchedExecution.status === 1 &&
    ABNORMAL_TERMINATION_REASONS.has(matchedExecution.terminationReason) &&
    matchedExecution.terminationReason !== 2
  );
  // Keep /goal active while a turn is running or waiting on a background task, timer, subagent, or approval.
  const execActive = !execExplicitCancel && isExecutionActive(matchedExecution);

  let trailingHealthyExecStep = -1;
  if (Array.isArray(executions)) {
    for (let i = executions.length - 1; i >= 0; i--) {
      const ex = executions[i];
      if (!ex || !Number.isInteger(ex.stepIndex)) continue;
      if (HEALTHY_EXECUTION_REASONS.has(ex.terminationReason)) {
        if (ex.stepIndex > trailingHealthyExecStep) trailingHealthyExecStep = ex.stepIndex;
      } else if (ABNORMAL_TERMINATION_REASONS.has(ex.terminationReason)) {
        break;
      }
    }
  }

  if (Array.isArray(turns)) {
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      if (!t || typeof t !== 'object') continue;
      const endStep = Number.isInteger(t.stepIndexEnd) ? t.stepIndexEnd : (Number.isInteger(t.stepIndexStart) ? t.stepIndexStart : -1);
      if (endStep <= threshold) continue;
      const isLast = i === turns.length - 1;
      if (t.status === 'stopped') {
        if (t.inferredStop) continue;
        if (isLast && execActive) continue;
        return {
          reason: 'stopped',
          stepIndex: endStep,
          atMs: Number.isFinite(t.completedAtMs) ? t.completedAtMs : null
        };
      }
      if (t.status === 'error' && !execActive && !(trailingHealthyExecStep > endStep)) {
        return {
          reason: 'error',
          stepIndex: endStep,
          atMs: Number.isFinite(t.completedAtMs) ? t.completedAtMs : null
        };
      }
    }
  }

  if (Array.isArray(executions)) {
    let recoveredAfterStep = -1;
    let firstUnrecovered = null;
    for (let i = executions.length - 1; i >= 0; i--) {
      const ex = executions[i];
      if (!ex || !Number.isInteger(ex.stepIndex)) continue;
      if (HEALTHY_EXECUTION_REASONS.has(ex.terminationReason) && ex.stepIndex > recoveredAfterStep) {
        recoveredAfterStep = ex.stepIndex;
      }
      if (ex.stepIndex <= threshold) continue;
      if (ABNORMAL_TERMINATION_REASONS.has(ex.terminationReason)) {
        // Non-cancel errors that later recovered (a subsequent healthy execution past this step)
        // or occurred while work is still active must not pause /goal.
        if (ex.terminationReason !== 2 && (execActive || recoveredAfterStep > ex.stepIndex)) {
          continue;
        }
        firstUnrecovered = {
          reason: ex.terminationReason === 2 ? 'stopped' : 'error',
          stepIndex: ex.stepIndex,
          atMs: null
        };
      }
    }
    if (firstUnrecovered) return firstUnrecovered;
  }

  if (execExplicitCancel || (execExplicitError && !execActive)) {
    const lastTurn = Array.isArray(turns) && turns.length ? turns.at(-1) : null;
    const lastTurnEnd = Number.isInteger(lastTurn?.stepIndexEnd)
      ? lastTurn.stepIndexEnd
      : (Number.isInteger(lastTurn?.stepIndexStart) ? lastTurn.stepIndexStart : -1);
    const execStep = Number.isInteger(matchedExecution.lastStepIndex)
      ? matchedExecution.lastStepIndex
      : (Number.isInteger(matchedExecution.turnStartStepIndex)
          ? matchedExecution.turnStartStepIndex
          : (Number.isInteger(matchedExecution.userTurnStartStepIndex)
              ? matchedExecution.userTurnStartStepIndex
              : lastTurnEnd));
    if (execStep > threshold) {
      return {
        reason: matchedExecution.terminationReason === 2 ? 'stopped' : 'error',
        stepIndex: execStep,
        atMs: null
      };
    }
  }

  return null;
}

export function syncConversationGoal(conversationId, transcriptGoal, goalsStore, { turns = [], executions = [], execution = null, now = Date.now() } = {}) {
  const saved = goalsStore?.get?.(conversationId) || null;
  const savedStep = Number.isInteger(saved?.sourceStepIndex) ? saved.sourceStepIndex : -1;
  // Drop a native-only saved record (e.g. auto-paused/cleared) if its /goal step was edited away or reverted.
  if (saved?.fromNative && savedStep >= 0 && (!transcriptGoal || transcriptGoal.markerOnly || transcriptGoal.stepIndex < savedStep) && Array.isArray(turns) && turns.length > 0) {
    goalsStore?.remove?.(conversationId);
    return resolveConversationGoal(transcriptGoal, null);
  }
  const resolved = resolveConversationGoal(transcriptGoal, saved);
  if (!resolved || resolved.status !== 'active') return resolved;
  const interruption = findGoalInterruption(resolved, { turns, executions, execution, conversationId });
  if (!interruption || !goalsStore?.setStatus) return resolved;
  const pauseAtMs = Number.isFinite(interruption.atMs) && interruption.atMs >= (resolved.startedAtMs || 0)
    ? interruption.atMs
    : now;
  const nativeActive = Boolean(transcriptGoal && !transcriptGoal.markerOnly);
  const pausedEntry = goalsStore.setStatus(conversationId, 'paused', {
    fallbackText: resolved.text,
    sourceStepIndex: resolved.stepIndex ?? transcriptGoal?.stepIndex ?? -1,
    sourceStartedAtMs: resolved.sourceStartedAtMs ?? (nativeActive ? transcriptGoal.startedAtMs : null),
    fromNative: !resolved.custom && nativeActive,
    currentStepIndex: interruption.stepIndex,
    startedAtMs: resolved.startedAtMs,
    now: pauseAtMs
  });
  return resolveConversationGoal(transcriptGoal, pausedEntry);
}

export function createGoalsStore(directory = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-max')) {
  const filePath = join(directory, 'goals.json');

  function readAll() {
    try {
      if (!existsSync(filePath)) return {};
      const parsed = readJsonFile(filePath);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeAll(map) {
    mkdirSync(directory, { recursive: true });
    const entries = Object.entries(map)
      .filter(([id, item]) => VALID_ID_RE.test(id) && item && typeof item === 'object' && VALID_STATUSES.has(item.status))
      .sort((a, b) => (Number(b[1].updatedAtMs) || 0) - (Number(a[1].updatedAtMs) || 0))
      .slice(0, 200);
    const clean = Object.fromEntries(entries);
    mkdirSync(directory, { recursive: true });
    writeAtomicFile(filePath, JSON.stringify(clean, null, 2) + '\n');
    return clean;
  }

  function ensureValidId(conversationId) {
    const id = String(conversationId || '').trim();
    if (!VALID_ID_RE.test(id)) throw new Error('无效的会话标识');
    return id;
  }

  return {
    get(conversationId) {
      if (!VALID_ID_RE.test(String(conversationId || ''))) return null;
      return readAll()[conversationId] || null;
    },
    remove(conversationId) {
      const id = String(conversationId || '').trim();
      if (!VALID_ID_RE.test(id)) return false;
      const all = readAll();
      if (!Object.hasOwn(all, id)) return false;
      delete all[id];
      writeAll(all);
      return true;
    },
    dropFromStep(conversationId, stepIndex) {
      const id = String(conversationId || '').trim();
      if (!VALID_ID_RE.test(id) || !Number.isInteger(stepIndex) || stepIndex < 0) return false;
      const all = readAll();
      const prev = all[id];
      if (!prev) return false;
      const srcStep = Number.isInteger(prev.sourceStepIndex) ? prev.sourceStepIndex : -1;
      const activeAfter = Number.isInteger(prev.activeAfterStepIndex) ? prev.activeAfterStepIndex : -1;
      if (srcStep >= stepIndex || (srcStep < 0 && activeAfter >= stepIndex)) {
        delete all[id];
        writeAll(all);
        return true;
      }
      return false;
    },
    save(conversationId, { text, checklist, guardrails, sourceStepIndex = -1, sourceStartedAtMs = null, currentStepIndex = -1, startedAtMs = null, replace = false, now = Date.now() } = {}) {
      const id = ensureValidId(conversationId);
      const normalized = normalizeGoalText(text);
      if (!normalized) throw new Error('目标内容不能为空');
      const all = readAll();
      const rawPrev = all[id];
      const sameStepReplaced = Boolean(
        rawPrev && Number.isInteger(sourceStepIndex) && sourceStepIndex >= 0 && sourceStepIndex === (rawPrev.sourceStepIndex ?? -1)
        && Number.isFinite(sourceStartedAtMs) && Number.isFinite(rawPrev.sourceStartedAtMs)
        && sourceStartedAtMs > rawPrev.sourceStartedAtMs + 500
      );
      const prev = !replace && rawPrev && !sameStepReplaced && !(Number.isInteger(sourceStepIndex) && sourceStepIndex >= 0 && sourceStepIndex > (rawPrev.sourceStepIndex ?? -1))
        ? rawPrev
        : null;
      const startMs = (prev && prev.status !== 'cleared' && Number.isFinite(prev.startedAtMs))
        ? prev.startedAtMs
        : (Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : now);
      const nextStatus = prev?.status === 'paused' ? 'paused' : 'active';
      const effectiveSource = Math.max(Number.isInteger(rawPrev?.sourceStepIndex) ? rawPrev.sourceStepIndex : -1, Number.isInteger(sourceStepIndex) ? sourceStepIndex : -1);
      const defaultActiveAfter = effectiveSource >= 0 ? effectiveSource - 1 : -1;
      const prevActiveAfter = prev && prev.status !== 'cleared' && Number.isInteger(prev.activeAfterStepIndex)
        ? prev.activeAfterStepIndex
        : defaultActiveAfter;
      const activeAfterStepIndex = nextStatus === 'active' && Number.isInteger(currentStepIndex) && currentStepIndex >= 0
        ? Math.max(prevActiveAfter, currentStepIndex)
        : prevActiveAfter;
      const nextSourceStartedAtMs = replace
        ? (Number.isFinite(sourceStartedAtMs) && sourceStartedAtMs > 0 ? sourceStartedAtMs : null)
        : (Number.isFinite(sourceStartedAtMs) && sourceStartedAtMs > 0
            ? sourceStartedAtMs
            : (Number.isFinite(prev?.sourceStartedAtMs) ? prev.sourceStartedAtMs : null));
      const next = {
        text: normalized,
        status: nextStatus,
        startedAtMs: startMs,
        updatedAtMs: now,
        pausedElapsedMs: nextStatus === 'paused' ? (prev.pausedElapsedMs ?? Math.max(0, now - startMs)) : null,
        sourceStepIndex: effectiveSource,
        ...(nextSourceStartedAtMs !== null ? { sourceStartedAtMs: nextSourceStartedAtMs } : {}),
        fromNative: false,
        editedAfterStepIndex: Number.isInteger(currentStepIndex) ? currentStepIndex : -1,
        activeAfterStepIndex,
        checklist: checklist !== undefined ? normalizeGoalChecklist(checklist) : normalizeGoalChecklist(prev?.checklist),
        guardrails: guardrails !== undefined ? normalizeGoalGuardrails(guardrails) : normalizeGoalGuardrails(prev?.guardrails)
      };
      all[id] = next;
      writeAll(all);
      return next;
    },
    setStatus(conversationId, status, { fallbackText = '', sourceStepIndex = -1, sourceStartedAtMs = null, fromNative = null, currentStepIndex = -1, startedAtMs = null, now = Date.now() } = {}) {
      const id = ensureValidId(conversationId);
      if (!['active', 'paused', 'cleared'].includes(status)) throw new Error('不支持的目标状态');
      const all = readAll();
      const rawPrev = all[id];
      const sameStepReplaced = Boolean(
        rawPrev && Number.isInteger(sourceStepIndex) && sourceStepIndex >= 0 && sourceStepIndex === (rawPrev.sourceStepIndex ?? -1)
        && Number.isFinite(sourceStartedAtMs) && Number.isFinite(rawPrev.sourceStartedAtMs)
        && sourceStartedAtMs > rawPrev.sourceStartedAtMs + 500
      );
      const prev = rawPrev && !sameStepReplaced && !(Number.isInteger(sourceStepIndex) && sourceStepIndex >= 0 && sourceStepIndex > (rawPrev.sourceStepIndex ?? -1))
        ? rawPrev
        : null;
      const effectiveSource = Math.max(Number.isInteger(rawPrev?.sourceStepIndex) ? rawPrev.sourceStepIndex : -1, Number.isInteger(sourceStepIndex) ? sourceStepIndex : -1);
      const nextSourceStartedAtMs = Number.isFinite(sourceStartedAtMs) && sourceStartedAtMs > 0
        ? sourceStartedAtMs
        : (Number.isFinite(prev?.sourceStartedAtMs) ? prev.sourceStartedAtMs : null);
      const nextFromNative = fromNative !== null ? Boolean(fromNative) : Boolean(prev?.fromNative);
      if (status === 'cleared') {
        const next = {
          text: '',
          status: 'cleared',
          startedAtMs: null,
          updatedAtMs: now,
          pausedElapsedMs: null,
          sourceStepIndex: effectiveSource,
          ...(nextSourceStartedAtMs !== null ? { sourceStartedAtMs: nextSourceStartedAtMs } : {}),
          fromNative: nextFromNative,
          editedAfterStepIndex: -1,
          activeAfterStepIndex: -1,
          checklist: [],
          guardrails: []
        };
        all[id] = next;
        writeAll(all);
        return next;
      }
      const text = normalizeGoalText(prev?.text || fallbackText);
      if (!text) throw new Error('当前没有可操作的目标');
      const prevStart = Number.isFinite(prev?.startedAtMs) && prev.startedAtMs > 0
        ? prev.startedAtMs
        : (Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : now);
      let nextStart = prevStart;
      let pausedElapsedMs = null;
      if (status === 'paused') {
        pausedElapsedMs = prev?.status === 'paused' && Number.isFinite(prev.pausedElapsedMs)
          ? prev.pausedElapsedMs
          : Math.max(0, now - prevStart);
      } else if (prev?.status === 'paused' && Number.isFinite(prev.pausedElapsedMs)) {
        nextStart = Math.max(1, now - prev.pausedElapsedMs);
      }
      const defaultActiveAfter = effectiveSource >= 0 ? effectiveSource - 1 : -1;
      const activeAfterStepIndex = status === 'active' && Number.isInteger(currentStepIndex) && currentStepIndex >= 0
        ? Math.max(prev?.activeAfterStepIndex ?? defaultActiveAfter, currentStepIndex)
        : (Number.isInteger(prev?.activeAfterStepIndex) ? prev.activeAfterStepIndex : defaultActiveAfter);
      const editedAfterStepIndex = status === 'active' && Number.isInteger(currentStepIndex) && currentStepIndex >= 0
        ? Math.max(prev?.editedAfterStepIndex ?? -1, currentStepIndex)
        : (prev?.editedAfterStepIndex ?? -1);
      const next = {
        text,
        status,
        startedAtMs: nextStart,
        updatedAtMs: now,
        pausedElapsedMs,
        sourceStepIndex: effectiveSource,
        ...(nextSourceStartedAtMs !== null ? { sourceStartedAtMs: nextSourceStartedAtMs } : {}),
        fromNative: nextFromNative,
        editedAfterStepIndex,
        activeAfterStepIndex,
        checklist: normalizeGoalChecklist(prev?.checklist),
        guardrails: normalizeGoalGuardrails(prev?.guardrails)
      };
      all[id] = next;
      writeAll(all);
      return next;
    }
  };
}
