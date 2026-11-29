const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizeIssue, readPhasePlan, renderWorkflow, workflowPath } = require('../out/workflow');

const issue = normalizeIssue({ projectId: 7, projectPath: 'group/repo', baseUrl: 'https://example.test' }, {
  iid: 8, title: 'Ticket title', description: 'Do the work', state: 'opened', labels: ['Ready', 'API'], assigneeId: '12',
});

test('renders pinned workflow templates with normalized Issue data and retry attempts', async () => {
  const source = '\uFEFF---\r\nagent:\r\n  max_turns: 2\r\n---\r\n{{ issue.identifier }} {{ issue.labels | join: "," }}'
    + '{% if attempt %} retry {{ attempt }}{% endif %}';
  assert.equal(await renderWorkflow(source, issue, null), '#8 ready,api');
  assert.equal(await renderWorkflow(source, issue, 1), '#8 ready,api retry 1');
  assert.equal(await renderWorkflow('{{ issue.assignee_id }} {{ issue.description }}', issue, null), '12 Do the work');
  assert.equal(await renderWorkflow('', issue, null), 'You are working on an issue from the configured tracker.');
});

test('rejects malformed YAML, non-map front matter, unknown Liquid names and file loading', async t => {
  const cases = [
    ['unterminated front matter', '---\nagent: {}', 'workflow_parse_error'],
    ['invalid YAML', '---\nagent: [\n---\ntext', 'workflow_parse_error'],
    ['non-map YAML', '---\n- agent\n---\ntext', 'workflow_front_matter_not_a_map'],
    ['unknown filter', '{{ issue.title | unknown_filter }}', 'template_parse_error'],
    ['unknown field', '{{ issue.unknown }}', 'template_render_error'],
    ['include tag', "{% include 'local.txt' %}", 'template_parse_error'],
    ['render tag', "{% render 'local.txt' %}", 'template_parse_error'],
    ['layout tag', "{% layout 'local.txt' %}", 'template_parse_error'],
  ];
  for (const [name, source, code] of cases) {
    await t.test(name, async () => assert.rejects(renderWorkflow(source, issue, null), { code }));
  }
});

test('accepts repository-relative workflow paths and rejects traversal or Git metadata', () => {
  assert.equal(workflowPath(), 'WORKFLOW.md');
  assert.equal(workflowPath('automation/Workflow.md'), 'automation/Workflow.md');
  for (const path of ['../WORKFLOW.md', '/WORKFLOW.md', 'a/../b', 'C:/Workflow.md', '.git/config', 'a\\b', 'WORKFLOW.md:ads']) {
    assert.throws(() => workflowPath(path), { code: 'workflow_parse_error' });
  }
});

test('rejects Red specifications outside the approved phase paths', () => {
  const phase = {
    title: 'Phase one', objective: 'Add behavior', acceptance: ['Check behavior'], paths: ['tests/'],
    checks: [], redReason: '', red: { command: ['node', '--test'], exitCode: 1, marker: 'assertion',
      inputs: ['src/'], prepare: true },
  };
  const result = { outcome: 'ready', summary: 'Plan', phases: [phase] };
  assert.throws(() => readPhasePlan(result), /階段計畫/);
  phase.red.inputs = ['tests/case.test.js'];
  assert.deepEqual(readPhasePlan(result).phases[0].red.command, ['node', '--test']);
});
