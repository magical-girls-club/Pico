import type { Execution, Thread, UiContribution } from '../core/types.js';
import type { ProjectionInput } from '../contracts/plugin-pipeline.js';
import type { PicoPlugin, PluginContext } from './host.js';

type GoalStatus = 'active' | 'paused' | 'needs_input' | 'completed' | 'cleared';
interface GoalEvidence {
  kind: 'execution' | 'canonical';
  id: string;
  summary: string;
}
interface ThreadGoal {
  id: string;
  threadId: string;
  text: string;
  constraints: string;
  completionCriteria: string;
  status: GoalStatus;
  recentProgress: string;
  blocker: string;
  evidence: GoalEvidence | null;
  // Legacy persisted fields from the removed automatic step limits.
  lastObservedSeq?: number;
  stepsInSession?: number;
  stepsWithoutProgress?: number;
  createdAt: string;
  updatedAt: string;
}
type GoalMap = Record<string, ThreadGoal>;

const EMPTY_MAP: GoalMap = {};

type GoalServices = Pick<PluginContext, 'threads' | 'executions' | 'continuations'>;
interface GoalProjectionInput extends ProjectionInput {
  provenance?: Array<{
    id: string;
    sourcePluginId: string;
    label: string;
    kind: 'canonical' | 'plugin' | 'rolling_segment';
    disposition: 'raw' | 'summary' | 'omitted';
    canonicalStartSeq?: number;
    canonicalEndSeq?: number;
    summaryVersion?: string;
    turnIndex?: number;
    reason?: string;
  }>;
}

function bodyObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function goalView(
  goal: ThreadGoal | undefined,
): Omit<ThreadGoal, 'lastObservedSeq' | 'stepsInSession' | 'stepsWithoutProgress'> | null {
  if (!goal) return null;
  const {
    lastObservedSeq: _lastObservedSeq,
    stepsInSession: _stepsInSession,
    stepsWithoutProgress: _stepsWithoutProgress,
    ...view
  } = goal;
  return view;
}

function defaultGoal(
  threadId: string,
  value: { text: string; constraints: string; completionCriteria: string },
): ThreadGoal {
  const now = new Date().toISOString();
  return {
    id: `goal:${threadId}:${Date.now()}`,
    threadId,
    text: value.text,
    constraints: value.constraints,
    completionCriteria: value.completionCriteria,
    status: 'active',
    recentProgress: '',
    blocker: '',
    evidence: null,
    createdAt: now,
    updatedAt: now,
  };
}

export const goalPlugin: PicoPlugin = {
  id: 'pico.goal',
  name: 'Goal',
  version: '0.1.0',
  defaultToolsEnabled: true,
  pipelinePriority: { projection: 20 },
  activate(pluginContext) {
    const context = pluginContext as PluginContext & GoalServices;
    const { state, canonical, pipelines, tools, continuations, threads, executions, ui, http } = context;
    const readGoals = (): GoalMap => {
      const value = state.get<unknown>('goals', EMPTY_MAP);
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as GoalMap) : EMPTY_MAP;
    };
    const getGoal = (threadId: string): ThreadGoal | undefined => readGoals()[threadId];
    const save = (goal: ThreadGoal): void => state.set('goals', { ...readGoals(), [goal.threadId]: goal });
    const maxSeq = (threadId: string): number =>
      canonical.list(threadId).reduce((max, record) => Math.max(max, record.seq), 0);
    const audit = (threadId: string, action: string, details: Record<string, unknown> = {}): void => {
      canonical.append(threadId, { plugin: 'pico.goal', action, ...details });
    };
    const validateThread = (threadId: string): Thread => {
      const thread = threads.get(threadId);
      if (!thread) throw new Error('Thread not found');
      return thread;
    };

    const withStatus = (goal: ThreadGoal, status: GoalStatus, patch: Partial<ThreadGoal> = {}): ThreadGoal => ({
      ...goal,
      ...patch,
      status,
      blocker: status === 'active' ? '' : (patch.blocker ?? goal.blocker),
      updatedAt: new Date().toISOString(),
    });

    continuations.register((threadId) => {
      const goal = getGoal(threadId);
      const thread = threads.get(threadId);
      // This is a read-only scheduling predicate. The durable Goal status owns
      // continuation; model-step counts do not pause an active Goal.
      return Boolean(goal?.status === 'active' && thread && thread.state !== 'paused' && thread.state !== 'pausing' && thread.state !== 'model_error');
    });

    pipelines.use('projection', async (input, next) => {
      const goal = getGoal(input.thread.id);
      if (!goal || goal.status === 'cleared') return next(input);
      const goalInstructions = [
        '<thread_goal>',
        `Goal: ${goal.text}`,
        ...(goal.constraints ? [`Constraints: ${goal.constraints}`] : []),
        ...(goal.completionCriteria ? [`Completion criteria: ${goal.completionCriteria}`] : []),
        ...(goal.status === 'active'
          ? [
              'Use goal_checkpoint for every Goal state decision. It requires action and progress. With action=continue, record a concise milestone and continue with the next concrete action. With action=block, put the reason and what is needed to unblock the work in progress; in the same assistant response, tell the user why you cannot continue and what would unblock it. With action=complete, use progress for a concise completion report that says how the completion criteria were verified. For block and complete, make goal_checkpoint the only tool call in that assistant response. Do not mark the Goal complete before its criteria are met. After a successful complete checkpoint, stop Goal work and give the user the concise result. If a checkpoint call fails, correct the call or continue useful work; do not repeat the same completion message while this Goal remains active.',
            ]
          : [
              `Status: ${goal.status}`,
              ...(goal.blocker ? [`Current blocker: ${goal.blocker}`] : []),
              ...(goal.status === 'needs_input'
                ? ['This legacy Goal is waiting for user input. Clearly state what is needed and do not continue Goal work until the user responds or resumes it.']
                : goal.status === 'paused'
                  ? ['Do not continue this Goal until the user resumes it.']
                  : ['This Goal is completed. Do not restart it unless the user asks.']),
            ]),
        '</thread_goal>',
      ].join('\n');
      const extended = input as GoalProjectionInput;
      return next({
        ...input,
        systemPrompt: `${input.systemPrompt}${input.systemPrompt ? '\n\n' : ''}${goalInstructions}`,
        provenance: [
          ...(extended.provenance ?? []),
          {
            id: goal.id,
            sourcePluginId: 'pico.goal',
            label: 'Thread Goal instructions',
            kind: 'plugin',
            disposition: 'raw',
          },
        ],
      });
    });

    tools.register(
      {
        name: 'goal_checkpoint',
        description:
          'Record progress and explicitly choose what happens to the current Goal. action=continue records progress and continues work; action=block pauses the Goal, with the reason and what is needed to unblock it in progress; action=complete marks the Goal complete, with a concise completion and verification report in progress. For block and complete, call this tool without other tool calls in the same assistant response. When blocking, explain the reason and what is needed to the user in the same assistant response. This cannot edit, clear, resume, or reopen the Goal.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['continue', 'block', 'complete'],
              description: 'The Goal outcome for this checkpoint: continue work, stop because it is blocked, or mark it complete.',
            },
            progress: {
              type: 'string',
              description:
                'For continue: concise progress made. For block: why work cannot continue and what would unblock it. For complete: concise result and how the completion criteria were verified.',
            },
          },
          required: ['action', 'progress'],
          additionalProperties: false,
        },
      },
      async (args, toolContext) => {
        const thread = toolContext.thread;
        if (!thread) throw new Error('Goal checkpoint requires a Thread context');
        let goal = getGoal(thread.id);
        if (!goal || goal.status === 'cleared') throw new Error('There is no active Goal in this Thread');
        if (goal.status === 'completed')
          throw new Error('The Goal is already completed; only the user can reopen or edit it');
        const progress = requiredString(args.progress, 'progress');
        const actionStatuses: Record<string, GoalStatus> = {
          continue: 'active',
          block: 'paused',
          complete: 'completed',
        };
        const hasAction = Object.prototype.hasOwnProperty.call(args, 'action');
        const requestedStatus = hasAction
          ? typeof args.action === 'string'
            ? actionStatuses[args.action]
            : undefined
          : args.status === undefined
            ? goal.status
            : args.status;
        if (!['active', 'needs_input', 'paused', 'completed'].includes(String(requestedStatus))) {
          throw new Error(hasAction ? 'Invalid Goal checkpoint action' : 'Invalid Goal checkpoint status');
        }
        if (goal.status !== 'active') {
          throw new Error('This Goal is not active; only the user can resume or edit it');
        }
        // Calls persisted before the action/progress schema may still carry status and evidence fields.
        let evidence: GoalEvidence | null = goal.evidence;
        let evidenceWarning: string | undefined;
        if (requestedStatus === 'completed') {
          const summary =
            typeof args.verificationSummary === 'string' && args.verificationSummary.trim()
              ? args.verificationSummary.trim()
              : progress;
          evidence = null;
          if (args.verificationRecordSeq !== undefined) {
            const seq = args.verificationRecordSeq;
            const record =
              typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1
                ? canonical.list(thread.id).find((item) => item.seq === seq)
                : undefined;
            if (!record || record.kind === 'plugin' || record.seq >= maxSeq(thread.id)) {
              evidenceWarning =
                'Optional evidence was not attached: the supplied seq is not a prior non-plugin Canonical record in this Thread. Completion was recorded without a citation.';
            } else {
              evidence = { kind: 'canonical', id: record.id, summary };
            }
          } else if (typeof args.verificationExecutionId === 'string' && args.verificationExecutionId.trim()) {
            const execution: Execution | null = executions.get(args.verificationExecutionId.trim());
            if (!execution || execution.threadId !== thread.id || execution.status !== 'completed') {
              evidenceWarning =
                'Optional evidence was not attached: the supplied execution ID is not a completed execution in this Thread. Completion was recorded without a citation.';
            } else {
              evidence = { kind: 'execution', id: execution.id, summary };
            }
          } else if (typeof args.verificationRecordId === 'string' && args.verificationRecordId.trim()) {
            const recordId = args.verificationRecordId.trim();
            const record = canonical.list(thread.id).find((item) => item.id === recordId);
            if (!record || record.kind === 'plugin' || record.seq >= maxSeq(thread.id)) {
              evidenceWarning =
                'Optional evidence was not attached: the supplied record ID is not a prior non-plugin Canonical record in this Thread. Completion was recorded without a citation.';
            } else {
              evidence = { kind: 'canonical', id: record.id, summary };
            }
          }
        }
        const status = requestedStatus as GoalStatus;
        const action = status === 'completed' ? 'complete' : status === 'active' ? 'continue' : 'block';
        goal = {
          ...goal,
          status,
          recentProgress: progress,
          blocker:
            status === 'needs_input' || status === 'paused'
              ? !hasAction && typeof args.blocker === 'string' && args.blocker.trim()
                ? args.blocker.trim()
                : progress
              : '',
          evidence,
          updatedAt: new Date().toISOString(),
        };
        state.transaction(() => {
          save(goal!);
          audit(thread.id, 'checkpoint', {
            checkpointAction: action,
            status,
            progress,
            blocker: goal!.blocker,
            evidence,
            ...(evidenceWarning ? { evidenceWarning } : {}),
          });
          if (status === 'paused' || status === 'needs_input')
            threads.pause(thread.id, goal!.blocker || `Goal ${status}`);
        });
        return { action, status, progress, blocker: goal.blocker, evidence, ...(evidenceWarning ? { evidenceWarning } : {}) };
      },
    );

    ui.contribute({
      slot: 'thread.toolbar',
      id: 'goal-panel',
      label: 'Goal',
      description: 'View and manage the current Thread Goal.',
      entry: 'webui',
      component: 'GoalPanel',
      supportsPopover: true,
    } satisfies UiContribution);
    http.register('GET', '/goal', ({ query }) => {
      const threadId = requiredString(query.get('threadId'), 'threadId');
      validateThread(threadId);
      return { threadId, goal: goalView(getGoal(threadId)) };
    });
    http.register('PUT', '/goal', ({ body }) => {
      const value = bodyObject(body);
      const threadId = requiredString(value.threadId, 'threadId');
      validateThread(threadId);
      const text = requiredString(value.text, 'text');
      const constraints = typeof value.constraints === 'string' ? value.constraints.trim() : '';
      const completionCriteria = requiredString(value.completionCriteria, 'completionCriteria');
      const previous = getGoal(threadId);
      if (previous && previous.status !== 'cleared') {
        const updated: ThreadGoal = {
          ...previous,
          text,
          constraints,
          completionCriteria,
          status: 'active',
          recentProgress: previous.text === text ? previous.recentProgress : '',
          blocker: '',
          evidence: null,
          updatedAt: new Date().toISOString(),
        };
        state.transaction(() => {
          save(updated);
          audit(threadId, 'edited', { text, constraints, completionCriteria });
        });
        return { threadId, goal: goalView(updated) };
      }
      const goal = defaultGoal(threadId, { text, constraints, completionCriteria });
      state.transaction(() => {
        save(goal);
        audit(threadId, 'created', { text, constraints, completionCriteria });
      });
      return { threadId, goal: goalView(goal) };
    });
    http.register('POST', '/goal/action', ({ body }) => {
      const value = bodyObject(body);
      const threadId = requiredString(value.threadId, 'threadId');
      validateThread(threadId);
      const goal = getGoal(threadId);
      if (!goal || goal.status === 'cleared') throw new Error('There is no Goal to update');
      if (value.action === 'clear') {
        const cleared = withStatus(goal, 'cleared', { blocker: '', evidence: null });
        state.transaction(() => {
          save(cleared);
          audit(threadId, 'cleared', { previousGoalId: goal.id });
        });
        return { threadId, goal: goalView(cleared) };
      }
      if (value.action === 'pause') {
        const paused = withStatus(goal, 'paused', {
          blocker:
            typeof value.reason === 'string' && value.reason.trim() ? value.reason.trim() : 'Paused by the user.',
        });
        state.transaction(() => {
          save(paused);
          audit(threadId, 'paused', { source: 'user', reason: paused.blocker });
          threads.pause(threadId, paused.blocker);
        });
        return { threadId, goal: goalView(paused) };
      }
      if (value.action === 'resume') {
        const active = withStatus(goal, 'active');
        state.transaction(() => {
          save(active);
          audit(threadId, 'resumed', { source: 'user' });
          threads.resume(threadId);
        });
        return { threadId, goal: goalView(active) };
      }
      throw new Error('action must be pause, resume, or clear');
    });
  },
};
