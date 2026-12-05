'use strict';

const { storage, STORAGE_ROOT, uid, safeId, cleanFileName } = require('./storage');
const { timelineEngine, RevisionConflictError, resolveDimensions } = require('./timeline-engine');
const { mediaService } = require('./media-service');
const { backupRecoveryService, BackupRecoveryService } = require('./backup-recovery-service');
const { projectPackageService, ProjectPackageService } = require('./project-package-service');
const { migrationService } = require('./migration-service');
const { dependencyManager } = require('./dependency-manager');
const { audioService } = require('./audio-service');
const { motionService, MOTION_TEMPLATES } = require('./motion-service');
const { renderService } = require('./render-service');
const { qaService } = require('./qa-service');
const { captionService } = require('./caption-service');
const { trackingService } = require('./tracking-service');
const { mediaIntelligenceService } = require('./media-intelligence-service');
const { productionService } = require('./production-service');
const { creativePlanService } = require('./creative-plan-service');
const compositor = require('../engine/compositor');
const colorPipeline = require('../engine/color-pipeline');
const { lutService } = require('./lut-service');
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
