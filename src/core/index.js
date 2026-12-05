'use strict';

const { storage, STORAGE_ROOT, uid, safeId, cleanFileName } = require('./storage');
const { timelineEngine, RevisionConflictError, resolveDimensions } = require('./timeline/timeline-engine');
const { mediaService } = require('./media/media-service');
const { backupRecoveryService, BackupRecoveryService } = require('./project/backup-recovery-service');
const { projectPackageService, ProjectPackageService } = require('./project/project-package-service');
const { migrationService } = require('./project/migration-service');
const { dependencyManager } = require('./dependency-manager');
const { audioService } = require('./audio/audio-service');
const { motionService, MOTION_TEMPLATES } = require('./creative/motion-service');
const { renderService } = require('./export/render-service');
const { qaService } = require('./review/qa-service');
const { captionService } = require('./speech/caption-service');
const { trackingService } = require('./vision/tracking-service');
const { mediaIntelligenceService } = require('./vision/media-intelligence-service');
const { productionService } = require('./production/production-service');
const { creativePlanService } = require('./direction/creative-plan-service');
const compositor = require('../engine/compositor');
const colorPipeline = require('../engine/color-pipeline');
const { lutService } = require('./color/lut-service');
const { getToolCapabilities, runExecutable } = require('../integrations/tool-locator');
const { publishAdapter } = require('../integrations/publish-adapter');

module.exports = {
  storage,
  STORAGE_ROOT,
  uid,
  safeId,
  cleanFileName,
  timelineEngine,
  RevisionConflictError,
  resolveDimensions,
  mediaService,
  backupRecoveryService,
  BackupRecoveryService,
  projectPackageService,
  ProjectPackageService,
  migrationService,
  dependencyManager,
  audioService,
  motionService,
  MOTION_TEMPLATES,
  renderService,
  qaService,
  captionService,
  trackingService,
  mediaIntelligenceService,
  productionService,
  creativePlanService,
  compositor,
  colorPipeline,
  lutService,
  getToolCapabilities,
  runExecutable,
  publishAdapter
};
