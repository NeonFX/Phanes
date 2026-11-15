'use strict';
// Direção criativa aberta: plano editorial revisável, pedidos do usuário por trecho, versões de trecho,
// proteção de decisões aprovadas e mundos visuais persistentes. Vocabulário livre: nada aqui obriga a
// escolher uma composição de lista fechada.
const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' }, O = { type: 'object' };
const SA = { type: 'array', items: S };
const def = (name, description, actions, properties) => ({ name, description, inputSchema: { type: 'object', required: ['projectId', 'action'], properties: { projectId: S, action: { type: 'string', enum: actions }, ...properties } } });

const DIRECTION_TOOL_DEFINITIONS = [
  def('creative_direction',
    'Editorial direction layer for ANY model (no closed scene vocabulary). Think before building and revise while building. ' +
    'context: compact material digest (edited speech as timed sentences + pauses, media, compositions, worlds, protected ranges, plan beats, open user requests) for a range or the whole video. ' +
    'plan / plan-brief (about, message, audience, audienceKnows, mustShow, emphasis, breathe, evidence, leaveAlone, visualLanguage{direction,typography,color,motion,framing,rhythm,sound}, userIntent) / beat (upsert 1–200 beats: id, start/end or startQuote/endQuote anchored to edited speech, intent, treatment{kind: free text e.g. "stay on presenter","punch-in","real screen evidence","authored world shot","silence"; description}, speech, audio, sources, persists[objectIds], transitionIn/Out, reviewCriteria[], status idea|planned|building|built|needs-revision|approved|dropped, artifacts{clipIds,compositionIds,worldShots,reviewIds,takeIds}, rationale, alternatives) / beat-remove / objects (persistent elements) / need-asset (declare missing real material instead of inventing it; needId+status to resolve) / observe (record what you SAW in a rendered result for a beat, optional status) / analyze (structural measurements: coverage, seconds per treatment, repeated-treatment runs, beats without intent/criteria/observation; no aesthetic score). Changing an approved beat requires reason. ' +
    'User direction: request-create (start,end or scope=next+seconds, instruction in natural language, preserve=true protects the range when the user asks to keep it) / requests / request-update (agent: in-progress|proposed|needs-user + message/takeId; accept/reject/choose is the user\'s) . ' +
    'Versions: take-save (snapshot of all clips in a range + rendered observation for later comparison) / takes / take-get / take-restore (restore a range from a take in one canonical transaction) / take-compare (side-by-side sheet at aligned times + measurement deltas + clip diff). ' +
    'protections lists user-protected ranges; agents cannot create/remove/edit inside them (PROTECTED_RANGE) — work around them or ask via a request.',
    ['context', 'plan', 'plan-brief', 'beat', 'beat-remove', 'objects', 'need-asset', 'observe', 'analyze', 'request-create', 'requests', 'request-update', 'take-save', 'takes', 'take-get', 'take-restore', 'take-compare', 'protections'],
    { start: N, end: N, limit: N, brief: O, beats: { type: 'array', maxItems: 200, items: O }, beat: O, beatId: S, reason: S, expectedPlanRevision: N, objects: { type: 'array', items: O }, needId: S, description: S, why: S, kind: S, status: S, mediaName: S, resolution: S, text: S, evidence: O, verdict: S,
      instruction: S, scope: { type: 'string', enum: ['range', 'next'] }, seconds: N, preserve: B, intent: S, requestId: S, message: S, takeId: S, chosenTakeId: S,
      label: S, note: S, observe: B, analysisFps: N, stripFps: N, expectedRevision: S, a: S, b: S, samples: N }),
  def('creative_world',
    'Persistent authored visual worlds: ONE original source (HTML/Canvas/SVG/Three.js/GSAP, same sandbox contract as creative_composition) with its own clock, declared persistent objects (id, description, roles[{at, meaning}]) and shared evolving state, sliced into shots (intervals of world time). Each shot is a regular Creative Engine composition (render/draft/sheet/review/attach unchanged) whose __creativeContext.world = {id, shotId, from, to, objects, state} and timeOffset = shot.from; import { world, shot, stateAt, roleOf, worldTime } from "creative/kit". ' +
    'save (create/update: html or sourceEdits, parameters or parametersPatch, parameterSchema, assets, objects, state or statePatch, timelineStart, sync, visualLanguage, intent; updates need expectedHash=worldHash) / get / list / shot (upsert shotId, from, to, intent, parameters|parametersPatch for shot-only overrides, optional timelineStart to revisit the world later) / shot-remove / sync-shots (propagate the current world to stale shots; unchanged shots keep their render, review and cache) / status (per-shot exists/stale/rendered/reviewed/attached clips + measured cost estimate) / history / revert. ' +
    'Use when continuity across scenes matters (an object that gains meaning, a chart that evolves, an element crossing a transition); a plain cut or staying on the presenter is often better.',
    ['save', 'get', 'list', 'shot', 'shot-remove', 'sync-shots', 'status', 'history', 'revert'],
    { worldId: S, name: S, intent: S, html: S, sourceEdits: { type: 'array', maxItems: 50, items: { type: 'object', properties: { find: S, replace: S, all: B }, required: ['find', 'replace'] } }, parameters: O, parametersPatch: O, parameterSchema: O, assets: { type: 'array', items: O }, objects: { type: 'array', items: O }, state: O, statePatch: O, visualLanguage: O, width: N, height: N, fps: N, timelineStart: N, sync: O, expectedHash: S, shotId: S, shotIds: SA, from: N, to: N, toHash: S })
];
const DIRECTION_TOOL_SCOPES = Object.fromEntries(DIRECTION_TOOL_DEFINITIONS.map(t => [t.name, 'read']));
const DIRECTION_EDIT_ACTIONS = {
  creative_direction: ['plan-brief', 'beat', 'beat-remove', 'objects', 'need-asset', 'observe', 'request-create', 'request-update', 'take-save', 'take-restore'],
  creative_world: ['save', 'shot', 'shot-remove', 'sync-shots', 'revert']
};
module.exports = { DIRECTION_TOOL_DEFINITIONS, DIRECTION_TOOL_SCOPES, DIRECTION_EDIT_ACTIONS };
