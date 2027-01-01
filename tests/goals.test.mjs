import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractTranscriptGoal, resolveConversationGoal, findGoalInterruption, syncConversationGoal, createGoalsStore } from '../lib/goals.mjs';
import { parseSessionData } from '../lib/session-parser.mjs';
import { parseRemoteTrajectorySession } from '../lib/remote-trajectory.mjs';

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

test('extractTranscriptGoal survives truncated </USER_REQUEST>, document appendices, and spaceless CJK /goal', () => {
  const truncatedDoc = [
    '<USER_REQUEST>',
    '/goal这个项目之前做过了，按 [Document #1: 第5章.docx] 跑第一轮实验',
    '',
    '---',
    '[Document: 第5章.docx | DOCX | 182.7 KiB -> Lossless local index (1,904 chars, 78 lines)]',
    '- Full extracted Markdown: `/tmp/document.md`',
    '<truncated 9509 bytes>',
    '</GOAL>',
    'Work thoroughly until every requirement of this goal is fulfilled. Include <!-- GOAL_COMPLETE --> only when satisfied.',
    'Cache Keep-Alive Hint: ...',
    '</ADDITIONAL_METADATA>'
  ].join('\n');
  const txDoc = extractTranscriptGoal([{ step_index: 3, type: 'USER_INPUT', content: truncatedDoc }]);
  assert.equal(txDoc?.status, 'active');
  assert.equal(txDoc?.stepIndex, 3);
  assert.equal(txDoc?.text, '这个项目之前做过了，按 [Document #1: 第5章.docx] 跑第一轮实验');

  const truncatedPlain = '<USER_REQUEST>\n/goal 完成重构并验证性能指标<truncated 5120 bytes>\n</GOAL>\n</ADDITIONAL_METADATA>';
  const txPlain = extractTranscriptGoal([{ step_index: 5, type: 'USER_INPUT', content: truncatedPlain }]);
  assert.equal(txPlain?.status, 'active');
  assert.equal(txPlain?.text, '完成重构并验证性能指标…');

  assert.equal(extractTranscriptGoal([{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/goals 查看目标列表\n</USER_REQUEST>' }]), null);
  assert.equal(extractTranscriptGoal([{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/goal-check 检查一下\n</USER_REQUEST>' }]), null);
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

test('syncConversationGoal does not auto-pause while background tasks, timers, subagents, or continuation states are active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-goals-bg-'));
  try {
    const store = createGoalsStore(dir);
    const txGoal = {
      text: '跑完四组消融实验并汇报结果',
      status: 'active',
      stepIndex: 3,
      startedAtMs: 1000,
      updatedAtMs: 1000,
      completedStepIndex: null
    };

    // 1. Background task / timer active (status=1, notFullyIdle=true, backgroundTaskCount=2) stays active even after a transient error
    const bgWithError = syncConversationGoal('conv-bg', txGoal, store, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 210, status: 'error', completedAtMs: 9000 }],
      executions: [{ index: 0, terminationReason: 1, stepIndex: 205 }],
      execution: {
        conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 210,
        terminationReason: 1, notFullyIdle: true, backgroundTaskCount: 2
      },
      now: 10000
    });
    assert.equal(bgWithError.status, 'active');
    assert.equal(store.get('conv-bg'), null);

    // 2. Waiting on approval, subagents, inFlightStep, or EARLY_CONTINUE/CHAINED (7/12) never pauses
    for (const execution of [
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 0, backgroundTaskCount: 1 },
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 0, live: { inFlightStep: true } },
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 0, notFullyIdle: false, live: { inFlightStep: true } },
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 4, waitingStepsCount: 1 },
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 4, hasRunningSubagents: true },
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 7 },
      { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 12 }
    ]) {
      assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
        turns: [{ stepIndexStart: 3, stepIndexEnd: 20, status: 'stopped', completedAtMs: 5000 }],
        execution
      }), null);
    }

    // 3. Daemon-only background task (notFullyIdle omitted) DOES still auto-pause on fatal error (terminationReason=1)
    // and does NOT suppress errors when terminationReason=4 (normal completion)
    assert.ok(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 20, status: 'error', completedAtMs: 5000 }],
      execution: { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 1, backgroundTaskCount: 1 }
    }));
    assert.ok(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 20, status: 'error', completedAtMs: 5000 }],
      executions: [{ index: 0, terminationReason: 1, stepIndex: 12 }],
      execution: { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 20, terminationReason: 4, backgroundTaskCount: 1 }
    }));

    // 3b. Transient error in executions stays active across scrolled SYSTEM_MESSAGE wakeup, steering turn, and clean recovery
    assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 211, status: 'running' }],
      executions: [{ index: 0, terminationReason: 1, stepIndex: 205 }],
      execution: { conversationId: 'conv-bg', status: 2, turnStartStepIndex: 211, isSystemTurn: true, notFullyIdle: true, backgroundTaskCount: 1 },
      conversationId: 'conv-bg'
    }), null);
    assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [
        { stepIndexStart: 3, stepIndexEnd: 210, status: 'stopped', inferredStop: true },
        { stepIndexStart: 211, stepIndexEnd: 212, status: 'running' }
      ],
      executions: [{ index: 0, terminationReason: 1, stepIndex: 205 }],
      execution: { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 211, userTurnStartStepIndex: 211, terminationReason: 4, notFullyIdle: true, backgroundTaskCount: 1 },
      conversationId: 'conv-bg'
    }), null);
    // Turn 1 transient error + Turn 2 steering while background work is active (or recovered by later healthy execution) stays active
    assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [
        { stepIndexStart: 3, stepIndexEnd: 210, status: 'error', completedAtMs: 9000 },
        { stepIndexStart: 211, stepIndexEnd: 212, status: 'running' }
      ],
      executions: [{ index: 0, terminationReason: 1, stepIndex: 210 }],
      execution: { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 211, userTurnStartStepIndex: 211, terminationReason: 4, notFullyIdle: true, backgroundTaskCount: 1 },
      conversationId: 'conv-bg'
    }), null);
    assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [
        { stepIndexStart: 3, stepIndexEnd: 210, status: 'error', completedAtMs: 9000 },
        { stepIndexStart: 211, stepIndexEnd: 215, status: 'complete', completedAtMs: 12000 }
      ],
      executions: [
        { index: 0, terminationReason: 1, stepIndex: 210 },
        { index: 1, terminationReason: 4, stepIndex: 215 }
      ],
      execution: { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 211, lastStepIndex: 215, terminationReason: 4 },
      conversationId: 'conv-bg'
    }), null);
    assert.equal(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 212, status: 'complete', completedAtMs: 11000 }],
      executions: [
        { index: 0, terminationReason: 1, stepIndex: 205 },
        { index: 1, terminationReason: 4, stepIndex: 212 }
      ],
      execution: { conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 212, terminationReason: 4 },
      conversationId: 'conv-bg'
    }), null);

    // Rollback/edit where an abandoned earlier branch had a higher healthy stepIndex must NOT mask a later lower-step error
    assert.deepEqual(findGoalInterruption({ status: 'active', stepIndex: 0, activeAfterStepIndex: -1 }, {
      turns: [{ stepIndexStart: 0, stepIndexEnd: 7, status: 'complete', completedAtMs: 5000 }],
      executions: [
        { index: 0, terminationReason: 4, stepIndex: 10 },
        { index: 1, terminationReason: 1, stepIndex: 6 }
      ],
      execution: null,
      conversationId: 'conv-rollback'
    }), { reason: 'error', stepIndex: 6, atMs: null });

    // 3c. Cross-conversation execution must be ignored (neither falsely pausing nor suppressing errors)
    assert.equal(syncConversationGoal('conv-a', txGoal, store, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 5, status: 'running' }],
      execution: { conversationId: 'conv-b', status: 1, turnStartStepIndex: 10, lastStepIndex: 20, terminationReason: 2 },
      now: 11500
    }).status, 'active');
    assert.ok(findGoalInterruption({ status: 'active', stepIndex: 3, activeAfterStepIndex: 2 }, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 5, status: 'error', completedAtMs: 4000 }],
      execution: { conversationId: 'conv-b', status: 2, turnStartStepIndex: 1, lastStepIndex: 2 },
      conversationId: 'conv-a'
    }));

    // 4. Explicit user cancel (terminationReason=2) STILL auto-pauses even while a background task is running
    const userCancelled = syncConversationGoal('conv-bg', txGoal, store, {
      turns: [{ stepIndexStart: 3, stepIndexEnd: 210, status: 'stopped', completedAtMs: 12000 }],
      execution: {
        conversationId: 'conv-bg', status: 1, turnStartStepIndex: 3, lastStepIndex: 210,
        terminationReason: 2, notFullyIdle: true, backgroundTaskCount: 2
      },
      now: 12500
    });
    assert.equal(userCancelled.status, 'paused');
    assert.equal(userCancelled.pausedElapsedMs, 11000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseSessionData + syncConversationGoal keeps /goal active across steering messages, partial snapshots, and silent stale background tasks', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-goals-e2e-'));
  try {
    mkdirSync(join(root, 'conversations'), { recursive: true });
    const store = createGoalsStore(join(root, 'plugin-data'));

    // A. Mid-turn steering message while a background task was running (no persisted USER_CANCELED)
    const steerLogs = join(root, 'brain', 'conv-steer', '.system_generated', 'logs');
    mkdirSync(steerLogs, { recursive: true });
    writeFileSync(join(steerLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 跑完实验\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:10Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-30T01:00:20Z', content: 'Tool is running as a background task' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-30T01:01:00Z', content: '<USER_REQUEST>\n只在本地跑\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:01:05Z', content: '收到，本地继续运行。' })
    ].join('\n') + '\n');
    const parsedSteer = parseSessionData('conv-steer', { includeSessions: false, appDataDir: root, cache: false });
    assert.equal(parsedSteer.turns[0].inferredStop, true);
    const goalSteer = syncConversationGoal('conv-steer', parsedSteer.transcriptGoal, store, {
      turns: parsedSteer.turns,
      executions: parsedSteer.executions,
      execution: { conversationId: 'conv-steer', status: 1, turnStartStepIndex: 3, lastStepIndex: 4, terminationReason: 4, notFullyIdle: true, backgroundTaskCount: 1 },
      now: Date.parse('2026-12-30T01:02:00Z')
    });
    assert.equal(goalSteer.status, 'active');
    assert.equal(store.get('conv-steer'), null);

    // B. Partial execution snapshot (status=1, contextUsage only, no turnStartStepIndex) must not mark a running turn stopped
    const partialLogs = join(root, 'brain', 'conv-partial', '.system_generated', 'logs');
    mkdirSync(partialLogs, { recursive: true });
    writeFileSync(join(partialLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 后台训练\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py' } }] })
    ].join('\n') + '\n');
    const parsedPartial = parseSessionData('conv-partial', {
      includeSessions: false,
      appDataDir: root,
      cache: false,
      execution: { conversationId: 'conv-partial', status: 1, contextUsage: { estimatedTokensUsed: 1000, maxContextTokens: 100000 } }
    });
    assert.equal(parsedPartial.turns[0].status, 'running');
    assert.equal(syncConversationGoal('conv-partial', parsedPartial.transcriptGoal, store, {
      turns: parsedPartial.turns,
      executions: parsedPartial.executions,
      execution: { conversationId: 'conv-partial', status: 1, contextUsage: { estimatedTokensUsed: 1000, maxContextTokens: 100000 } }
    }).status, 'active');

    // C. Silent background task running >10m (stale db with pending GENERIC RUNNING step, no assistantPreview)
    // sets inferredStop and does not auto-pause /goal; a >10m crash WITHOUT a pending background task DOES pause /goal.
    const staleLogs = join(root, 'brain', 'conv-stale-bg', '.system_generated', 'logs');
    mkdirSync(staleLogs, { recursive: true });
    const staleTx = join(staleLogs, 'transcript.jsonl');
    const staleDbPath = join(root, 'conversations', 'conv-stale-bg.db');
    writeFileSync(staleTx, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 长训练任务\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-30T01:00:06Z', content: 'Created At: 2026-12-30T01:00:06+08:00\nTool is running as a background task' })
    ].join('\n') + '\n');
    const db = new DatabaseSync(staleDbPath);
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
    db.close();
    const oldTime = new Date(Date.now() - 15 * 60 * 1000);
    utimesSync(staleTx, oldTime, oldTime);
    utimesSync(staleDbPath, oldTime, oldTime);
    const parsedStale = parseSessionData('conv-stale-bg', { includeSessions: false, appDataDir: root, cache: false });
    assert.equal(parsedStale.turns[0].status, 'stopped');
    assert.equal(parsedStale.turns[0].inferredStop, true);
    assert.equal(syncConversationGoal('conv-stale-bg', parsedStale.transcriptGoal, store, {
      turns: parsedStale.turns,
      executions: parsedStale.executions
    }).status, 'active');

    // Local transcript schedule/invoke_subagent/run_workflow without step.tool_name on GENERIC still counts as pending bg (>10m stays active)
    const schedLogs = join(root, 'brain', 'conv-stale-sched', '.system_generated', 'logs');
    mkdirSync(schedLogs, { recursive: true });
    const schedTx = join(schedLogs, 'transcript.jsonl');
    const schedDbPath = join(root, 'conversations', 'conv-stale-sched.db');
    writeFileSync(schedTx, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 本地定时任务\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 900 } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-30T01:00:06Z', content: 'Created At: 2026-12-30T01:00:06+08:00\nScheduled timer for 900s' })
    ].join('\n') + '\n');
    const schedDb = new DatabaseSync(schedDbPath);
    schedDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
    schedDb.close();
    utimesSync(schedTx, oldTime, oldTime);
    utimesSync(schedDbPath, oldTime, oldTime);
    const parsedSched = parseSessionData('conv-stale-sched', { includeSessions: false, appDataDir: root, cache: false });
    assert.equal(parsedSched.turns[0].status, 'stopped');
    assert.equal(parsedSched.turns[0].inferredStop, true);
    assert.equal(syncConversationGoal('conv-stale-sched', parsedSched.transcriptGoal, store, {
      turns: parsedSched.turns,
      executions: parsedSched.executions
    }).status, 'active');

    const crashLogs = join(root, 'brain', 'conv-stale-crash', '.system_generated', 'logs');
    mkdirSync(crashLogs, { recursive: true });
    const crashTx = join(crashLogs, 'transcript.jsonl');
    const crashDbPath = join(root, 'conversations', 'conv-stale-crash.db');
    writeFileSync(crashTx, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 无后台崩溃任务\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'read_file', args: { Path: 'a.js' } }] })
    ].join('\n') + '\n');
    const crashDb = new DatabaseSync(crashDbPath);
    crashDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
    crashDb.close();
    utimesSync(crashTx, oldTime, oldTime);
    utimesSync(crashDbPath, oldTime, oldTime);
    const parsedCrash = parseSessionData('conv-stale-crash', { includeSessions: false, appDataDir: root, cache: false });
    assert.equal(parsedCrash.turns[0].status, 'stopped');
    assert.equal(parsedCrash.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('conv-stale-crash', parsedCrash.transcriptGoal, store, {
      turns: parsedCrash.turns,
      executions: parsedCrash.executions
    }).status, 'paused');

    // Stale >10m crash where a foreground tool was RUNNING (not a background task), or a background task already completed (even out-of-order), DOES pause /goal
    for (const [id, extraSteps] of [
      ['conv-stale-fg-run', [
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-30T01:00:06Z', content: 'Created At: 2026-12-30T01:00:06+08:00\nReading file...' })
      ]],
      ['conv-stale-bg-done', [
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-30T01:00:06Z', content: 'Created At: 2026-12-30T01:00:06+08:00\nTool is running as a background task' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-12-30T01:00:07Z', content: 'Created At: 2026-12-30T01:00:07+08:00\nCompleted At: 2026-12-30T01:00:08+08:00\nOK' }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-30T01:00:06Z', content: 'Created At: 2026-12-30T01:00:06+08:00\nCompleted At: 2026-12-30T01:01:00+08:00\nDone' })
      ]]
    ]) {
      const ldir = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(ldir, { recursive: true });
      const ltx = join(ldir, 'transcript.jsonl');
      const ldbPath = join(root, 'conversations', `${id}.db`);
      writeFileSync(ltx, [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 崩溃检测\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] }),
        ...extraSteps
      ].join('\n') + '\n');
      const ldb = new DatabaseSync(ldbPath);
      ldb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
      ldb.close();
      utimesSync(ltx, oldTime, oldTime);
      utimesSync(ldbPath, oldTime, oldTime);
      const parsed = parseSessionData(id, { includeSessions: false, appDataDir: root, cache: false });
      assert.equal(parsed.turns[0].status, 'stopped', id);
      assert.equal(parsed.turns[0].inferredStop, undefined, id);
      assert.equal(syncConversationGoal(id, parsed.transcriptGoal, store, {
        turns: parsed.turns,
        executions: parsed.executions
      }).status, 'paused', id);
    }

    // D. SQLite E2E: transient error written to executor_metadata then recovered by background wakeup stays active
    const recLogs = join(root, 'brain', 'conv-rec', '.system_generated', 'logs');
    mkdirSync(recLogs, { recursive: true });
    writeFileSync(join(recLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 恢复实验\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py' } }] }),
      JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', created_at: '2026-12-30T01:00:10Z', content: 'transient EOF' }),
      JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', created_at: '2026-12-30T01:00:20Z', content: 'task finished' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:25Z', content: '训练完成，继续下一步。' })
    ].join('\n') + '\n');
    const recDb = new DatabaseSync(join(root, 'conversations', 'conv-rec.db'));
    recDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
    // field 1 terminationReason=1, field 3 stepIndex=2; then field 1 terminationReason=4, field 3 stepIndex=4
    recDb.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(0, Buffer.from([0x08, 0x01, 0x18, 0x02]));
    recDb.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(1, Buffer.from([0x08, 0x04, 0x18, 0x04]));
    recDb.close();
    const parsedRec = parseSessionData('conv-rec', { includeSessions: false, appDataDir: root, cache: false });
    assert.equal(parsedRec.turns[0].status, 'complete');
    assert.equal(syncConversationGoal('conv-rec', parsedRec.transcriptGoal, store, {
      turns: parsedRec.turns,
      executions: parsedRec.executions,
      execution: { conversationId: 'conv-rec', status: 1, turnStartStepIndex: 0, lastStepIndex: 4, terminationReason: 4 }
    }).status, 'active');

    // E. Explicit cancel on a switched-away background-task tab (summary-only snapshot with status=1, terminationReason=2, notFullyIdle=true) pauses /goal
    const cancelBgLogs = join(root, 'brain', 'conv-cancel-bg', '.system_generated', 'logs');
    mkdirSync(cancelBgLogs, { recursive: true });
    writeFileSync(join(cancelBgLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 后台取消测试\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py' } }] })
    ].join('\n') + '\n');
    const cancelBgExec = { conversationId: 'conv-cancel-bg', status: 1, terminationReason: 2, notFullyIdle: true, backgroundTaskCount: 1 };
    const parsedCancelBg = parseSessionData('conv-cancel-bg', { includeSessions: false, appDataDir: root, cache: false, execution: cancelBgExec });
    assert.equal(parsedCancelBg.turns[0].status, 'stopped');
    assert.equal(parsedCancelBg.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('conv-cancel-bg', parsedCancelBg.transcriptGoal, store, {
      turns: parsedCancelBg.turns,
      executions: parsedCancelBg.executions,
      execution: cancelBgExec
    }).status, 'paused');

    // E2. Switched-away yielded background task whose last step was text-only PLANNER_RESPONSE (turns[0].status==='complete')
    // explicitly canceled with summary-only snapshot (no lastStepIndex/turnStartStepIndex) still pauses /goal
    const cancelTextLogs = join(root, 'brain', 'conv-cancel-text', '.system_generated', 'logs');
    mkdirSync(cancelTextLogs, { recursive: true });
    writeFileSync(join(cancelTextLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 后台文本汇报取消\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '训练已在后台跑着，结束后马上汇报。' })
    ].join('\n') + '\n');
    const cancelTextExec = { conversationId: 'conv-cancel-text', status: 1, terminationReason: 2, notFullyIdle: true, backgroundTaskCount: 1 };
    const parsedCancelText = parseSessionData('conv-cancel-text', { includeSessions: false, appDataDir: root, cache: false, execution: cancelTextExec });
    assert.equal(parsedCancelText.turns[0].status, 'stopped');
    assert.equal(parsedCancelText.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('conv-cancel-text', parsedCancelText.transcriptGoal, store, {
      turns: parsedCancelText.turns,
      executions: parsedCancelText.executions,
      execution: cancelTextExec
    }).status, 'paused');
    // Direct findGoalInterruption fallback when turns still show complete and execution is summary-only explicit cancel
    assert.ok(findGoalInterruption({ status: 'active', stepIndex: 0, activeAfterStepIndex: -1 }, {
      turns: [{ stepIndexStart: 0, stepIndexEnd: 1, status: 'complete', completedAtMs: 2000 }],
      execution: cancelTextExec,
      conversationId: 'conv-cancel-text'
    }));

    // E3. Lagging execution snapshot from an older canceled Turn 1 (turnStartStepIndex: 0, lastStepIndex: 5)
    // must NOT overwrite a newly resumed & completed Turn 2 (stepIndexStart: 6..7)
    const staleExecLogs = join(root, 'brain', 'conv-stale-exec', '.system_generated', 'logs');
    mkdirSync(staleExecLogs, { recursive: true });
    writeFileSync(join(staleExecLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-30T01:00:00Z', content: '<USER_REQUEST>\n/goal 恢复后防滞后取消\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:00:05Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] }),
      JSON.stringify({ step_index: 6, type: 'USER_INPUT', created_at: '2026-12-30T01:02:00Z', content: '<USER_REQUEST>\n继续推进当前目标\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', created_at: '2026-12-30T01:02:05Z', content: '已完成本步。' })
    ].join('\n') + '\n');
    store.setStatus('conv-stale-exec', 'active', { fallbackText: '恢复后防滞后取消', sourceStepIndex: 0, currentStepIndex: 5, now: Date.parse('2026-12-30T01:01:50Z') });
    const laggingExec = { conversationId: 'conv-stale-exec', status: 1, turnStartStepIndex: 0, lastStepIndex: 5, terminationReason: 2 };
    const parsedLagging = parseSessionData('conv-stale-exec', { includeSessions: false, appDataDir: root, cache: false, execution: laggingExec });
    assert.equal(parsedLagging.turns[1].status, 'complete');
    assert.equal(syncConversationGoal('conv-stale-exec', parsedLagging.transcriptGoal, store, {
      turns: parsedLagging.turns,
      executions: parsedLagging.executions,
      execution: laggingExec,
      now: Date.parse('2026-12-30T01:02:10Z')
    }).status, 'active');

    // F. Remote Control (rc~... without DB executions): canceled PLANNER_RESPONSE (with or without partial text, single or multi-turn),
    // canceled foreground tool step, and ERROR PLANNER_RESPONSE pause /goal; killed background task + normal steering stay active
    const rcCancelled = parseRemoteTrajectorySession('rc~dev~cancel1', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 远程任务' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 6, createdMs: 2000, completedMs: 3000, content: '', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] },
        { stepIndex: 2, type: 'USER_INPUT', status: 3, createdMs: 4000, content: '换个方向' },
        { stepIndex: 3, type: 'PLANNER_RESPONSE', status: 3, createdMs: 5000, completedMs: 6000, content: '好的。' }
      ]
    });
    assert.equal(rcCancelled.turns[0].status, 'stopped');
    assert.equal(rcCancelled.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('rc~dev~cancel1', rcCancelled.transcriptGoal, store, {
      turns: rcCancelled.turns,
      executions: rcCancelled.executions,
      now: 7000
    }).status, 'paused');

    const rcPartialCancel = parseRemoteTrajectorySession('rc~dev~partial-cancel', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 远程流式中断' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 6, createdMs: 2000, completedMs: 3000, content: '已经写了一半但被用户点停止...' }
      ]
    });
    assert.equal(rcPartialCancel.turns[0].status, 'stopped');
    assert.equal(rcPartialCancel.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('rc~dev~partial-cancel', rcPartialCancel.transcriptGoal, store, {
      turns: rcPartialCancel.turns, executions: rcPartialCancel.executions, now: 4000
    }).status, 'paused');

    const rcSingleCancel = parseRemoteTrajectorySession('rc~dev~single-cancel', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 远程单轮取消' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 6, createdMs: 2000, completedMs: 3000, content: '', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] }
      ]
    });
    assert.equal(rcSingleCancel.turns[0].status, 'stopped');
    assert.equal(rcSingleCancel.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('rc~dev~single-cancel', rcSingleCancel.transcriptGoal, store, {
      turns: rcSingleCancel.turns, executions: rcSingleCancel.executions, now: 4000
    }).status, 'paused');

    const rcFgToolCancel = parseRemoteTrajectorySession('rc~dev~fg-tool-cancel', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 前台工具中断' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 3, createdMs: 2000, completedMs: 2500, content: '', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] },
        { stepIndex: 2, type: 'GENERIC', status: 6, toolCallId: 't1', toolName: 'run_command', createdMs: 2600, content: 'Running pytest...' },
        { stepIndex: 3, type: 'USER_INPUT', status: 3, createdMs: 4000, content: '换条命令' },
        { stepIndex: 4, type: 'PLANNER_RESPONSE', status: 3, createdMs: 5000, completedMs: 6000, content: '好的。' }
      ]
    });
    assert.equal(rcFgToolCancel.turns[0].status, 'stopped');
    assert.equal(rcFgToolCancel.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('rc~dev~fg-tool-cancel', rcFgToolCancel.transcriptGoal, store, {
      turns: rcFgToolCancel.turns, executions: rcFgToolCancel.executions, now: 7000
    }).status, 'paused');

    const rcSingleFgCancel = parseRemoteTrajectorySession('rc~dev~single-fg-cancel', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 单轮前台工具中断' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 3, createdMs: 2000, completedMs: 2500, content: '', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] },
        { stepIndex: 2, type: 'GENERIC', status: 6, toolCallId: 't1', toolName: 'run_command', createdMs: 2600, content: 'Running pytest...' }
      ]
    });
    assert.equal(rcSingleFgCancel.turns[0].status, 'stopped');
    assert.equal(rcSingleFgCancel.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('rc~dev~single-fg-cancel', rcSingleFgCancel.transcriptGoal, store, {
      turns: rcSingleFgCancel.turns, executions: rcSingleFgCancel.executions, now: 7000
    }).status, 'paused');

    // Mounted RC foreground tool cancel with proto-default terminationReason=0 (both without and with pre-tool text) still pauses /goal
    const rcMountedFgCancel = parseRemoteTrajectorySession('rc~dev~mounted-fg-cancel', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 挂载态前台工具中断' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 3, createdMs: 2000, completedMs: 2500, content: '先跑一下测试', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] },
        { stepIndex: 2, type: 'GENERIC', status: 6, toolCallId: 't1', toolName: 'run_command', createdMs: 2600, content: 'Running pytest...' }
      ]
    }, { execution: { conversationId: 'rc~dev~mounted-fg-cancel', status: 1, turnStartStepIndex: 0, lastStepIndex: 2, terminationReason: 0 } });
    assert.equal(rcMountedFgCancel.turns[0].status, 'stopped');
    assert.equal(rcMountedFgCancel.turns[0].inferredStop, undefined);
    assert.equal(syncConversationGoal('rc~dev~mounted-fg-cancel', rcMountedFgCancel.transcriptGoal, store, {
      turns: rcMountedFgCancel.turns,
      executions: rcMountedFgCancel.executions,
      execution: { conversationId: 'rc~dev~mounted-fg-cancel', status: 1, turnStartStepIndex: 0, lastStepIndex: 2, terminationReason: 0 },
      now: 7000
    }).status, 'paused');

    const rcPlannerError = parseRemoteTrajectorySession('rc~dev~planner-err', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 远程报错' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 7, createdMs: 2000, completedMs: 2500, content: '' }
      ]
    });
    assert.equal(rcPlannerError.turns[0].status, 'error');
    assert.equal(syncConversationGoal('rc~dev~planner-err', rcPlannerError.transcriptGoal, store, {
      turns: rcPlannerError.turns, executions: rcPlannerError.executions, now: 4000
    }).status, 'paused');

    const rcKilledBg = parseRemoteTrajectorySession('rc~dev~killed-bg', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 杀掉旧后台任务' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 3, createdMs: 2000, completedMs: 2500, content: '', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] },
        { stepIndex: 2, type: 'GENERIC', status: 6, toolCallId: 't1', toolName: 'run_command', createdMs: 2600, content: 'Tool is running as a background task' },
        { stepIndex: 3, type: 'PLANNER_RESPONSE', status: 3, createdMs: 3000, completedMs: 3500, content: '已清理旧后台任务并继续。' }
      ]
    });
    assert.equal(rcKilledBg.turns[0].status, 'complete');
    assert.equal(syncConversationGoal('rc~dev~killed-bg', rcKilledBg.transcriptGoal, store, {
      turns: rcKilledBg.turns, executions: rcKilledBg.executions, now: 4000
    }).status, 'active');

    const rcSteered = parseRemoteTrajectorySession('rc~dev~steer1', {
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', status: 3, createdMs: 1000, content: '/goal 远程插话任务' },
        { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 3, createdMs: 2000, completedMs: 3000, content: '', toolCalls: [{ id: 't1', name: 'run_command', args: {} }] },
        { stepIndex: 2, type: 'GENERIC', status: 2, createdMs: 3100, content: 'Tool is running as a background task' },
        { stepIndex: 3, type: 'USER_INPUT', status: 3, createdMs: 4000, content: '只在本地跑' },
        { stepIndex: 4, type: 'PLANNER_RESPONSE', status: 3, createdMs: 5000, completedMs: 6000, content: '收到。' }
      ]
    });
    assert.equal(rcSteered.turns[0].inferredStop, true);
    assert.equal(syncConversationGoal('rc~dev~steer1', rcSteered.transcriptGoal, store, {
      turns: rcSteered.turns,
      executions: rcSteered.executions,
      now: 7000
    }).status, 'active');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
    const example = { type: 'PLANNER_RESPONSE', content: '~~~html\n<!-- GOAL_COMPLETE -->' };
    assert.equal(extractTranscriptGoal([...codeOnlySteps, example])?.status, 'active', 'streaming code block');
    assert.equal(extractTranscriptGoal([{ type: 'PLANNER_RESPONSE', content: '请勿输出 <!-- GOAL_COMPLETE --> 这段示例' }]), null);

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

    const partial = syncConversationGoal('conv-edit', null, store, {
      turns: [{ stepIndexStart: 8, stepIndexEnd: 12, status: 'complete' }]
    });
    assert.equal(partial?.status, 'paused', 'a tail-only snapshot omits the original goal step');
    assert.equal(store.get('conv-edit')?.text, '旧目标');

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
