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
const compositor = require('./compositor');
const { getToolCapabilities, runExecutable } = require('../integrations/tool-locator');
const { obsAdapter } = require('../integrations/obs-adapter');
const { robloxAdapter } = require('../integrations/roblox-adapter');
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
  getToolCapabilities,
  runExecutable,
  obsAdapter,
  robloxAdapter,
  publishAdapter
};
