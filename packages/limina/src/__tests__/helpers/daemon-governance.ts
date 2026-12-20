import type {
  DerivedReferenceGraphData,
  ReportGovernanceTask,
  RequestGovernanceTask,
  RequestGovernanceTaskResponse,
} from '../../daemon/protocol';

export function graphRule(id: string): RequestGovernanceTask {
  return {
    cache: true,
    checkId: id,
    requestId: id,
    taskId: 'graph:check',
    subtaskId: 'graph:routes',
    dependencies: ['derived-reference-graph'],
  };
}

export function graphSuccess(
  id: string,
  reply: RequestGovernanceTaskResponse,
): ReportGovernanceTask {
  if (reply.kind !== 'execute' || !reply.payload)
    throw new Error('Expected a graph payload.');
  const projects = (reply.payload as DerivedReferenceGraphData).nodes.length;
  return {
    requestId: id,
    taskId: 'graph:check',
    subtaskId: 'graph:routes',
    versions: reply.versions,
    status: 'ok',
    summary: { checks: projects, projects },
  };
}

export function coverageRule(id: string): RequestGovernanceTask {
  return {
    cache: true,
    checkId: id,
    requestId: id,
    taskId: 'proof:check',
    subtaskId: 'proof:source-coverage',
    dependencies: [
      'proof-coverage',
      'proof-allowlist',
      'proof-allowlist-paths',
    ],
  };
}
