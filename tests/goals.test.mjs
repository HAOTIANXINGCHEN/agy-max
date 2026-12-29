import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractTranscriptGoal, resolveConversationGoal, findGoalInterruption, syncConversationGoal, createGoalsStore } from '../lib/goals.mjs';

test('extractTranscriptGoal tracks /goal activation, completion, and cancellation markers', () => {
  const activeSteps = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-24T05:00:00Z', content: '<USER_REQUEST>\n/goal 把全部测试修绿并清理无用导入\n</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T05:01:00Z', content: '正在修复第 1 组测试…' }
  ];
  const txActive = extractTranscriptGoal(activeSteps);
  assert.equal(txActive.status, 'active');
  assert.equal(txActive.text, '把全部测试修绿并清理无用导入');
  assert.equal(txActive.stepIndex, 0);

  const completedSteps = [
    ...activeSteps,
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T05:05:00Z', content: '全部通过！\n<!-- GOAL_COMPLETE -->' }
  ];
  const txCompleted = extractTranscriptGoal(completedSteps);
  assert.equal(txCompleted.status, 'completed');
  assert.equal(txCompleted.completedStepIndex, 2);

  const cancelledSteps = [
    ...activeSteps,
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T05:06:00Z', content: '已取消\n<!-- GOAL_CANCELLED -->' }
  ];
  assert.equal(extractTranscriptGoal(cancelledSteps).status, 'cleared');
});

test('extractTranscriptGoal keeps pasted-text refs but drops the truncated paste bodies and hidden mentions', () => {
  // Shape of a real transcript.jsonl step: the log keeps ~2KB at each end of the content and marks the cut.
  const content = '<USER_REQUEST>\n/goal [Pasted text #5 +133 lines] [Pasted text #6 +121 lines]  写好代码并跑 smoke test\n\n---\n[Pasted text #5 +133 lines]\n# 实验计划\n1. 数据<truncated 38143 bytes>结束\n\n---\n[Pasted text #6 +121 lines]\n尾部@[]()\n</USER_REQUEST>';
  const tx = extractTranscriptGoal([{ step_index: 4, type: 'USER_INPUT', content }]);
  assert.equal(tx.text, '[Pasted text #5 +133 lines] [Pasted text #6 +121 lines]  写好代码并跑 smoke test');
  const plain = extractTranscriptGoal([{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/goal 修好测试@[]()\n</USER_REQUEST>' }]);
  assert.equal(plain.text, '修好测试');
});

test('createGoalsStore and resolveConversationGoal support live edits, pause/resume elapsed time, and clearing native goals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-'));
  try {
    const store = createGoalsStore(dir);
    const txGoal = {
      text: '原始目标内容',
      status: 'active',
      stepIndex: 2,
      startedAtMs: 1000,
      updatedAtMs: 1000,
      completedStepIndex: null
    };

    const initial = resolveConversationGoal(txGoal, store.get('conv-1'));
    assert.equal(initial.status, 'active');
    assert.equal(initial.text, '原始目标内容');
    assert.equal(initial.custom, false);

    store.save('conv-1', {
      text: '/goal 修改后的新目标内容',
      checklist: [
        { id: 'c1', text: ' 跑通单测 ', done: true },
        { id: 'c2', text: '清理无用导入', done: false },
        { id: 'c3', text: '   ', done: false }
      ],
      guardrails: ['run_tests', 'minimal_diff', 'invalid_guardrail', 'run_tests'],
      sourceStepIndex: 2,
      currentStepIndex: 4,
      startedAtMs: 1000,
      now: 5000
    });
    const edited = resolveConversationGoal(txGoal, store.get('conv-1'));
    assert.equal(edited.status, 'active');
    assert.equal(edited.text, '修改后的新目标内容');
    assert.equal(edited.startedAtMs, 1000);
    assert.equal(edited.updatedAtMs, 5000);
    assert.equal(edited.custom, true);
    assert.deepEqual(edited.checklist, [
      { id: 'c1', text: '跑通单测', done: true },
      { id: 'c2', text: '清理无用导入', done: false }
    ]);
    assert.deepEqual(edited.guardrails, ['run_tests', 'minimal_diff']);

    store.setStatus('conv-1', 'paused', { now: 9000 });
    const paused = resolveConversationGoal(txGoal, store.get('conv-1'));
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pausedElapsedMs, 8000);
    assert.equal(paused.checklist.length, 2);
    assert.deepEqual(paused.guardrails, ['run_tests', 'minimal_diff']);

    store.setStatus('conv-1', 'active', { now: 20000 });
    const resumed = resolveConversationGoal(txGoal, store.get('conv-1'));
    assert.equal(resumed.status, 'active');
    assert.equal(resumed.startedAtMs, 12000);
    assert.equal(resumed.checklist.length, 2);
    assert.deepEqual(resumed.guardrails, ['run_tests', 'minimal_diff']);

    store.setStatus('conv-1', 'cleared', { sourceStepIndex: 2, now: 25000 });
    const cleared = resolveConversationGoal(txGoal, store.get('conv-1'));
    assert.equal(cleared.status, 'cleared');
    assert.equal(cleared.clearedNative, true);

    assert.throws(() => store.save('../bad', { text: 'x' }), /无效/);
    assert.throws(() => store.save('conv-1', { text: '   ' }), /不能为空/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('syncConversationGoal auto-pauses on user abort or network disconnect, stays paused on follow-up turns, and only resumes on explicit play', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-interrupt-'));
  try {
    const store = createGoalsStore(dir);
    const txGoal = {
      text: '修复所有编译错误并跑通单测',
      status: 'active',
      stepIndex: 10,
      startedAtMs: 1000,
      updatedAtMs: 1000,
      completedStepIndex: null
    };

    // 1. Active turn hit a transient error that is currently retrying (execution.status === 2) -> stays active
    const retrying = syncConversationGoal('conv-int', txGoal, store, {
      turns: [{ stepIndexStart: 10, stepIndexEnd: 11, status: 'error', completedAtMs: 3000 }],
      execution: { conversationId: 'conv-int', status: 2, turnStartStepIndex: 10, terminationReason: 0 },
      now: 3500
    });
    assert.equal(retrying.status, 'active');
    assert.equal(store.get('conv-int'), null);

    // 2. Turn stops externally (user cancel / stopped at step 12, completedAtMs = 6000) -> auto-pauses and freezes elapsed at 5000ms
    const paused = syncConversationGoal('conv-int', txGoal, store, {
      turns: [{ stepIndexStart: 10, stepIndexEnd: 12, status: 'stopped', completedAtMs: 6000 }],
      execution: { conversationId: 'conv-int', status: 1, turnStartStepIndex: 10, lastStepIndex: 12, terminationReason: 2 },
      now: 9000
    });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pausedElapsedMs, 5000);
    assert.equal(paused.pausedNative, true);
    assert.equal(store.get('conv-int').status, 'paused');

    // 3. User triggers conversation again with normal message ("继续" at step 13..14) -> stays paused!
    const duringContinue = syncConversationGoal('conv-int', txGoal, store, {
      turns: [
        { stepIndexStart: 10, stepIndexEnd: 12, status: 'stopped', completedAtMs: 6000 },
        { stepIndexStart: 13, stepIndexEnd: 13, status: 'running', completedAtMs: null }
      ],
      execution: { conversationId: 'conv-int', status: 2, turnStartStepIndex: 13, terminationReason: 0 },
      now: 15000
    });
    assert.equal(duringContinue.status, 'paused');
    assert.equal(duringContinue.pausedElapsedMs, 5000);

    // Even if model emits <!-- GOAL_CANCELLED --> on step 14 to silence native StopHook while paused, UI goal remains paused
    const txAfterPauseCancel = { ...txGoal, status: 'cleared', completedStepIndex: 14 };
    const afterContinue = syncConversationGoal('conv-int', txAfterPauseCancel, store, {
      turns: [
        { stepIndexStart: 10, stepIndexEnd: 12, status: 'stopped', completedAtMs: 6000 },
        { stepIndexStart: 13, stepIndexEnd: 14, status: 'complete', completedAtMs: 18000 }
      ],
      execution: { conversationId: 'conv-int', status: 1, turnStartStepIndex: 13, lastStepIndex: 14, terminationReason: 4 },
      now: 20000
    });
    assert.equal(afterContinue.status, 'paused');
    assert.equal(afterContinue.pausedNative, false);
    assert.equal(afterContinue.pausedElapsedMs, 5000);

    // 4. User clicks the triangle Play button (▶) at step 14 (now = 30000) -> resumes active without re-triggering on step 12's old stop!
    store.setStatus('conv-int', 'active', { sourceStepIndex: 10, currentStepIndex: 14, now: 30000 });
    const afterPlayIdle = syncConversationGoal('conv-int', txAfterPauseCancel, store, {
      turns: [
        { stepIndexStart: 10, stepIndexEnd: 12, status: 'stopped', completedAtMs: 6000 },
        { stepIndexStart: 13, stepIndexEnd: 14, status: 'complete', completedAtMs: 18000 }
      ],
      execution: { conversationId: 'conv-int', status: 1, turnStartStepIndex: 13, lastStepIndex: 14, terminationReason: 4 },
      now: 32000
    });
    assert.equal(afterPlayIdle.status, 'active');
    assert.equal(afterPlayIdle.startedAtMs, 25000);

    // 5. Subsequent turn (step 15..16) drops due to network disconnect (status: 'error', terminationReason: 1) -> auto-pauses again!
    const pausedAgain = syncConversationGoal('conv-int', txAfterPauseCancel, store, {
      turns: [
        { stepIndexStart: 10, stepIndexEnd: 12, status: 'stopped', completedAtMs: 6000 },
        { stepIndexStart: 13, stepIndexEnd: 14, status: 'complete', completedAtMs: 18000 },
        { stepIndexStart: 15, stepIndexEnd: 16, status: 'error', completedAtMs: 37000 }
      ],
      execution: { conversationId: 'conv-int', status: 1, turnStartStepIndex: 15, lastStepIndex: 16, terminationReason: 1 },
      now: 38000
    });
    assert.equal(pausedAgain.status, 'paused');
    assert.equal(pausedAgain.pausedElapsedMs, 12000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findGoalInterruption supports instant 0ms abort and persisted executor_metadata fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-zero-'));
  try {
    const store = createGoalsStore(dir);
    const txGoal = { text: '快速中止测试', status: 'active', stepIndex: 4, startedAtMs: 5000, updatedAtMs: 5000, completedStepIndex: null };
    const pausedZero = syncConversationGoal('conv-zero', txGoal, store, {
      turns: [],
      executions: [{ index: 0, terminationReason: 2, stepIndex: 4 }],
      now: 5000
    });
    assert.equal(pausedZero.status, 'paused');
    assert.equal(pausedZero.pausedElapsedMs, 0);
    assert.ok(findGoalInterruption({ status: 'active', stepIndex: 4, activeAfterStepIndex: 3 }, {
      executions: [{ index: 0, terminationReason: 1, stepIndex: 5 }]
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('goals preserve entries read from UTF-8 BOM JSON when saving', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-bom-'));
  try {
    writeFileSync(join(dir, 'goals.json'), '\uFEFF{"old":{"text":"Existing goal","status":"active"}}');
    const store = createGoalsStore(dir);
    store.save('new', { text: 'New goal' });
    assert.equal(store.get('old').text, 'Existing goal');
    assert.equal(store.get('new').text, 'New goal');
    assert.deepEqual(readdirSync(dir), ['goals.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('goals.save floors activeAfterStepIndex with currentStepIndex so historical interruptions do not auto-pause a newly saved goal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-floor-'));
  try {
    const store = createGoalsStore(dir);
    const saved = store.save('conv-floor', {
      text: '完成剩余重构并跑通回归测试',
      sourceStepIndex: 2,
      currentStepIndex: 10,
      now: 5000
    });
    assert.equal(saved.status, 'active');
    assert.equal(saved.activeAfterStepIndex, 10);

    // An earlier stopped turn at step 8 must NOT immediately pause the newly saved active goal
    const synced = syncConversationGoal('conv-floor', null, store, {
      turns: [{ stepIndexStart: 6, stepIndexEnd: 8, status: 'stopped', completedAtMs: 4000 }],
      execution: { conversationId: 'conv-floor', status: 1, turnStartStepIndex: 6, lastStepIndex: 8, terminationReason: 2 },
      now: 6000
    });
    assert.equal(synced.status, 'active');

    const paused = syncConversationGoal('conv-floor', null, store, {
      turns: [{ stepIndexEnd: 11, status: 'stopped', completedAtMs: 6500 }], now: 6500
    });
    assert.equal(paused.status, 'paused');
    assert.equal(store.save('conv-floor', { text: '补充目标', currentStepIndex: 11, now: 6750 }).status, 'paused');

    // Clearing and re-saving ignores stale cleared activeAfterStepIndex and floors at the new currentStepIndex
    store.setStatus('conv-floor', 'cleared', { sourceStepIndex: 2, now: 7000 });
    const resaved = store.save('conv-floor', {
      text: '重新开始新目标',
      sourceStepIndex: 2,
      currentStepIndex: 12,
      now: 8000
    });
    assert.equal(resaved.status, 'active');
    assert.equal(resaved.activeAfterStepIndex, 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractTranscriptGoal survives truncated USER_INPUT without </USER_REQUEST>, no-space CJK /goal, and [Document:] appendices', () => {
  const truncatedDocGoal = [
    '<USER_REQUEST>',
    '/goal这个项目之前做过了 [Document #1: 第5章.docx] 先保存需求再做第一轮实验',
    '',
    '---',
    '[Document: 第5章.docx | DOCX | 182.7 KiB -> Lossless local index (1,904 chars, 78 lines)]',
    '- Full extracted Markdown: `/tmp/doc.md`',
    '<truncated 9509 bytes>',
    '</GOAL>',
    'Work thoroughly until every requirement of this goal is fulfilled. Include <!-- GOAL_COMPLETE --> only when done.',
    '</ADDITIONAL_METADATA>'
  ].join('\n');
  const tx = extractTranscriptGoal([{ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-29T16:04:59Z', content: truncatedDocGoal }]);
  assert.ok(tx);
  assert.equal(tx.status, 'active');
  assert.equal(tx.stepIndex, 3);
  assert.equal(tx.text, '这个项目之前做过了 [Document #1: 第5章.docx] 先保存需求再做第一轮实验');

  // Truncated pure prose goal without appendix keeps head with ellipsis and drops tail metadata
  const truncatedPlain = '<USER_REQUEST>\n/goal 把所有核心接口都压测一遍<truncated 4096 bytes>\n</GOAL>\n</ADDITIONAL_METADATA>';
  const txPlain = extractTranscriptGoal([{ step_index: 0, type: 'USER_INPUT', content: truncatedPlain }]);
  assert.equal(txPlain?.text, '把所有核心接口都压测一遍…');

  // Unrelated slash commands sharing the /goal prefix must NOT trigger goal mode
  assert.equal(extractTranscriptGoal([
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/goals list all\n</USER_REQUEST>' },
    { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n/goal-check status\n</USER_REQUEST>' }
  ]), null);
});

test('extractTranscriptGoal ignores markers inside code blocks/inline code and completes manual goals on real markers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-markers-'));
  try {
    const store = createGoalsStore(dir);
    const codeOnlySteps = [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/goal 修复目标栏逻辑\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: '代码里用了 `<!-- GOAL_COMPLETE -->` 和：\n```js\nif (reply.includes("<!-- GOAL_CANCELLED -->")) return;\n```' }
    ];
    assert.equal(extractTranscriptGoal(codeOnlySteps)?.status, 'active');

    const emptyFenceThenDone = [
      ...codeOnlySteps,
      { step_index: 2, type: 'PLANNER_RESPONSE', content: '```\n```\n修复完成！\n<!-- GOAL_COMPLETE -->' }
    ];
    assert.equal(extractTranscriptGoal(emptyFenceThenDone)?.status, 'completed');

    // Manual goal ("Set as goal" without any /goal slash command) completes when model emits <!-- GOAL_COMPLETE -->
    store.save('conv-manual', { text: '手动设定的目标', sourceStepIndex: 2, currentStepIndex: 4, now: 1000 });
    const manualSteps = [
      { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\n手动设定的目标\n</USER_REQUEST>' },
      { step_index: 5, type: 'PLANNER_RESPONSE', content: '已全部处理完毕。\n<!-- GOAL_COMPLETE -->' }
    ];
    const markerTx = extractTranscriptGoal(manualSteps);
    assert.equal(markerTx?.markerOnly, true);
    assert.equal(markerTx?.status, 'completed');
    assert.equal(resolveConversationGoal(markerTx, null), null);
    assert.equal(resolveConversationGoal(markerTx, store.get('conv-manual')), null);

    // replace: true starts a fresh active goal even when an older goal was paused with checklist/guardrails
    store.save('conv-replace', { text: '旧目标', checklist: [{ text: '旧检查项', done: false }], guardrails: ['run_tests'], now: 1000 });
    store.setStatus('conv-replace', 'paused', { now: 3000 });
    const fresh = store.save('conv-replace', { text: '新目标', sourceStepIndex: 6, currentStepIndex: 8, replace: true, now: 5000 });
    assert.equal(fresh.status, 'active');
    assert.equal(fresh.startedAtMs, 5000);
    assert.deepEqual(fresh.checklist, []);
    assert.deepEqual(fresh.guardrails, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in-place edit/revert at the same stepIndex supersedes paused/cleared native goals and drops removed native goals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-edit-'));
  try {
    const store = createGoalsStore(dir);
    const originalTx = { text: '旧目标', status: 'active', stepIndex: 3, startedAtMs: 10000, updatedAtMs: 10000, completedStepIndex: null };
    const paused = syncConversationGoal('conv-edit', originalTx, store, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 5, status: 'stopped', completedAtMs: 15000 }],
      now: 15000
    });
    assert.equal(paused.status, 'paused');
    assert.equal(store.get('conv-edit').fromNative, true);
    assert.equal(store.get('conv-edit').sourceStartedAtMs, 10000);

    // Re-sending step 3 with newer timestamp supersedes the stale paused entry on the same stepIndex
    const editedTx = { text: '改后的新目标', status: 'active', stepIndex: 3, startedAtMs: 20000, updatedAtMs: 20000, completedStepIndex: null };
    const afterEdit = syncConversationGoal('conv-edit', editedTx, store, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 4, status: 'running', completedAtMs: null }],
      now: 21000
    });
    assert.equal(afterEdit.status, 'active');
    assert.equal(afterEdit.text, '改后的新目标');
    assert.equal(afterEdit.custom, false);

    // Editing step 3 to remove /goal drops the native-only paused record instead of resurrecting it
    const afterRemove = syncConversationGoal('conv-edit', null, store, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 4, status: 'complete', completedAtMs: 25000 }],
      now: 25000
    });
    assert.equal(afterRemove, null);
    assert.equal(store.get('conv-edit'), null);

    // dropFromStep drops goals at/after the reverted step and preserves earlier goals
    store.save('conv-drop', { text: '第5步目标', sourceStepIndex: 5, currentStepIndex: 6, now: 1000 });
    assert.equal(store.dropFromStep('conv-drop', 7), false);
    assert.ok(store.get('conv-drop'));
    assert.equal(store.dropFromStep('conv-drop', 5), true);
    assert.equal(store.get('conv-drop'), null);

    // Transient error in persisted executions must NOT pause while that turn is actively retrying (execution.status === 2)
    assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 6, status: 'running' }],
      executions: [{ index: 0, terminationReason: 1, stepIndex: 5 }],
      execution: { conversationId: 'conv-retry', status: 2, turnStartStepIndex: 3, terminationReason: 0 }
    }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
