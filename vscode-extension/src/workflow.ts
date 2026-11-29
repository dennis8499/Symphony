import { Liquid } from 'liquidjs';
import { isMap, parseDocument } from 'yaml';
import { parseChecks, type CheckCommand } from './appServer';
import { issueUrl, type BoardSettings, type Issue } from './gitlab';

const liquid = new Liquid({
  strictVariables: true, strictFilters: true, ownPropertyOnly: true,
  parseLimit: 128 * 1024, renderLimit: 1000, memoryLimit: 512 * 1024,
});
for (const tag of ['include', 'render', 'layout']) delete liquid.tags[tag];

export class WorkflowError extends Error {
  constructor(readonly code: 'missing_workflow_file' | 'workflow_parse_error' | 'workflow_front_matter_not_a_map'
    | 'template_parse_error' | 'template_render_error', message: string) {
    super(code + ' · ' + message);
  }
}

function repoPath(value: unknown, directory = false): value is string {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\\:*?"<>|\x00-\x1f\x7f]/.test(value)) return false;
  const path = directory && value.endsWith('/') ? value.slice(0, -1) : value;
  return path.split('/').every(part => part && !/[. ]$/.test(part) && part.toLowerCase() !== '.git');
}

export function workflowPath(value?: string): string {
  const path = value?.trim() || 'WORKFLOW.md';
  if (!repoPath(path)) throw new WorkflowError('workflow_parse_error', '工作流程須使用有效的倉庫相對檔案路徑。');
  return path;
}

export function normalizeIssue(settings: BoardSettings, issue: Issue) {
  return {
    id: String(settings.projectId) + ':' + issue.iid, native_ref: { project_id: settings.projectId, iid: issue.iid },
    identifier: '#' + issue.iid, title: issue.title, description: issue.description, state: issue.state,
    url: issueUrl(settings, issue.iid), priority: null, branch_name: null, assignee_id: issue.assigneeId ?? null,
    labels: issue.labels.map(label => label.toLowerCase()), blocked_by: [], dispatchable: true,
    created_at: issue.createdAt ?? null, updated_at: issue.updatedAt ?? null,
  };
}

export type WorkflowIssue = ReturnType<typeof normalizeIssue>;

export async function renderWorkflow(source: string, issue: WorkflowIssue, attempt: number | null): Promise<string> {
  let body = source.replace(/^\uFEFF/, '');
  const opening = /^---(?:\r?\n|$)/.exec(body);
  if (opening) {
    const rest = body.slice(opening[0].length);
    const closing = /^---(?:\r?\n|$)/m.exec(rest);
    if (!closing) throw new WorkflowError('workflow_parse_error', 'YAML front matter 缺少結尾分隔線。');
    const yaml = parseDocument(rest.slice(0, closing.index));
    if (yaml.errors.length || yaml.warnings.length) throw new WorkflowError('workflow_parse_error', 'YAML front matter 格式無效。');
    if (!isMap(yaml.contents)) throw new WorkflowError('workflow_front_matter_not_a_map', 'YAML front matter 必須是對應表。');
    body = rest.slice(closing.index + closing[0].length);
  }
  let template;
  try { template = liquid.parse(body.trim() || 'You are working on an issue from the configured tracker.'); }
  catch { throw new WorkflowError('template_parse_error', '工作流程含有無效的 Liquid 範本或未知過濾器。'); }
  try { return await liquid.render(template, { issue, attempt }); }
  catch { throw new WorkflowError('template_render_error', '工作流程含有未知變數，或超出渲染限制。'); }
}

interface RedCheck {
  command: CheckCommand;
  exitCode: number;
  marker: string;
  inputs: string[];
  prepare: boolean;
}

export interface WorkflowPhase {
  title: string;
  objective: string;
  paths: string[];
  acceptance: string[];
  red: RedCheck | null;
  redReason: string;
  checks: CheckCommand[];
  refactor: string | null;
}

export interface PhasePlan {
  summary: string;
  phases: WorkflowPhase[];
}

export interface PlanSnapshot extends PhasePlan {
  issue: WorkflowIssue;
}

const string = { type: 'string' };
const strings = { type: 'array', items: string };
const commands = { type: 'array', items: strings };
const schema = (properties: Record<string, unknown>) =>
  ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });

export const planSchema = schema({
  outcome: { type: 'string', enum: ['ready', 'blocked'] }, summary: string,
  phases: { type: 'array', items: schema({
    title: string, objective: string, paths: strings, acceptance: strings, checks: commands, redReason: string,
    refactor: { type: ['string', 'null'] },
    red: { anyOf: [schema({ command: strings, exitCode: { type: 'integer' }, marker: string, inputs: strings,
      prepare: { type: 'boolean' } }), { type: 'null' }] },
  }) },
});

const invalidPlan = () => new Error('Codex 未提供可核准的階段計畫。請檢查驗收條件、路徑與驗證設定。');

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidPlan();
  return value as Record<string, unknown>;
}

function content(value: unknown, max = 2000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw invalidPlan();
  return value.trim();
}

function paths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64 || !value.every(path => repoPath(path, true))) throw invalidPlan();
  return [...new Set(value)];
}

export function withinPaths(path: string, allowed: string[]): boolean {
  return allowed.some(item => item.endsWith('/') ? path.startsWith(item) : path === item);
}

export function uniqueChecks(commands: CheckCommand[]): CheckCommand[] {
  return [...new Map(commands.map(command => [JSON.stringify(command), command])).values()];
}

export function phaseChecks(phase: WorkflowPhase): CheckCommand[] {
  return uniqueChecks(phase.red ? [phase.red.command, ...phase.checks] : phase.checks);
}

export function readPhasePlan(value: unknown): PhasePlan {
  const output = object(value);
  const summary = content(output.summary);
  if (output.outcome === 'blocked') throw new Error('規劃受阻 · ' + summary);
  if (output.outcome !== 'ready' || !Array.isArray(output.phases) || !output.phases.length || output.phases.length > 8) {
    throw invalidPlan();
  }
  const phases: WorkflowPhase[] = output.phases.map(value => {
    const phase = object(value);
    const allowed = paths(phase.paths);
    if (!Array.isArray(phase.acceptance) || !phase.acceptance.length || phase.acceptance.length > 16) throw invalidPlan();
    const checks = parseChecks(phase.checks);
    let red: RedCheck | null = null;
    if (phase.red !== null) {
      const check = object(phase.red);
      const inputs = paths(check.inputs);
      if (typeof check.exitCode !== 'number' || !Number.isInteger(check.exitCode) || check.exitCode === 0
        || typeof check.prepare !== 'boolean' || !inputs.every(input => withinPaths(input, allowed))) throw invalidPlan();
      red = { command: parseChecks([check.command])[0], exitCode: check.exitCode, marker: content(check.marker, 256),
        inputs, prepare: check.prepare };
    }
    return { title: content(phase.title, 160), objective: content(phase.objective), paths: allowed,
      acceptance: phase.acceptance.map(item => content(item)), checks, red, redReason: red ? '' : content(phase.redReason),
      refactor: phase.refactor === null || phase.refactor === undefined ? null : content(phase.refactor) };
  });
  return { summary, phases };
}

export function planningPrompt(rendered: string, existing: boolean): string {
  return [
    rendered,
    'Read applicable AGENTS.md and existing project goals, plans and phase files. Inspect the checkout read-only.',
    'Propose 1 to 8 ordered phases with objective, allowed repository-relative files (directories end in /), acceptance and exact argv checks.',
    'Use Red when applicable. Specify an exact argv, nonzero exitCode, literal output marker, test/config input paths and whether to prepare the tests first. List ordinary files that the candidate Git tree can capture. Explain any Red omission in redReason.',
    'Plan the minimum Green change and verify each phase. Set refactor to a scoped refactoring objective or null.',
    'The extension owns all approvals, Git history and GitLab writes. Never put secrets in the plan.',
    existing ? 'The checkout has existing changes. Include their inspection and review in the first phase. Treat any missing historical test evidence as unavailable.' : '',
  ].filter(Boolean).join('\n\n');
}
