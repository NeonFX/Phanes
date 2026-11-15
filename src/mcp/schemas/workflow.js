'use strict';
const S = { type: 'string' }, O = { type: 'object' };
const WORKFLOW_TOOL_DEFINITIONS = [{
  name: 'creative_workflow',
  description: 'Execute resumable professional-talking-head, narrative-explainer or software-demonstration workflows, adapted from Herk. One canonical timeline; existing MCP operations; no paid services, arbitrary scripts or source changes. discover returns contracts. start requires imported mediaName/materialType and an EMPTY project. Each resume executes one durable stage. Checkpoints require reviewed cut IDs, story rationale, exact render evidence per scene, then actual MP4 hash and contextual visual/narrative observations with listening status. status returns next operation and CAS version. Reconcile never blindly replays interrupted timeline mutations. Scope checked per stage; build/review/export require render. External agent judgments are recorded as interventions, never claimed unattended.',
  inputSchema: { type: 'object', required: ['action'], properties: {
    action: { type: 'string', enum: ['discover', 'start', 'status', 'resume', 'checkpoint', 'reconcile', 'cancel'] },
    projectId: S, workflowId: S, runId: S, inputs: O, expectedVersion: { type: 'integer', minimum: 0 }, expectedRevision: S,
    gate: { type: 'string', enum: ['cut-review', 'story-review', 'visual-review', 'delivery-review'] }, decisions: O
  } }
}];
module.exports = { WORKFLOW_TOOL_DEFINITIONS, WORKFLOW_TOOL_SCOPES: { creative_workflow: 'read' } };
