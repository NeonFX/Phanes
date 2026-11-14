'use strict';
// Fixed trusted worker; never accepts or evaluates agent code.
const { parentPort } = require('node:worker_threads');
parentPort.postMessage(require('./tool-locator').getToolCapabilities());
