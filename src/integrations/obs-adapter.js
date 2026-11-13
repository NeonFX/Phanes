'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, uid, safeId, cleanFileName } = require('../core/storage');
const { mediaService } = require('../core/media-service');

class ObsAdapter {
  getConfig() {
    return {
      wsUrl: process.env.OBS_WS_URL || 'ws://127.0.0.1:4455',
      hasPassword: Boolean(process.env.OBS_PASSWORD),
      noAuth: process.env.OBS_NO_AUTH === '1'
    };
  }

  async sendRequest(requestType, requestData = {}) {
    const { wsUrl } = this.getConfig();
    if (typeof WebSocket === 'undefined') {
      throw new Error('Node.js sem suporte a WebSocket global. Use Node.js 22+.');
    }
    const password = process.env.OBS_PASSWORD || '';

    return new Promise((resolve, reject) => {
      let settled = false;
      let ws = null;
      const timer = setTimeout(() => finish(new Error('Tempo limite de conexão com o OBS WebSocket excedido')), 6000);

      function finish(err, data) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws?.close();
        } catch {}
        if (err) reject(err);
        else resolve(data);
      }

      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        finish(err);
        return;
      }

      ws.addEventListener('error', () => {
        finish(new Error(`OBS Studio não acessível em ${wsUrl}. Verifique se o servidor obs-websocket está ativo.`));
      });

      ws.addEventListener('message', event => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.op === 0) {
          const auth = msg.d?.authentication;
          const identify = { rpcVersion: 1 };
          if (auth) {
            if (!password && process.env.OBS_NO_AUTH !== '1') {
              finish(new Error('OBS requer senha: defina a variável de ambiente OBS_PASSWORD ao iniciar o servidor'));
              return;
            }
            const secret = crypto.createHash('sha256').update(password + auth.salt).digest('base64');
            identify.authentication = crypto.createHash('sha256').update(secret + auth.challenge).digest('base64');
          }
          ws.send(JSON.stringify({ op: 1, d: identify }));
        } else if (msg.op === 2) {
          ws.send(
            JSON.stringify({
              op: 6,
              d: {
                requestType,
                requestId: uid('obs'),
                requestData
              }
            })
          );
        } else if (msg.op === 7) {
          if (msg.d?.requestStatus?.result) {
            finish(null, msg.d.responseData || { ok: true });
          } else {
            finish(new Error(msg.d?.requestStatus?.comment || `OBS rejeitou comando ${requestType}`));
          }
        }
      });
    });
  }

  async getStatus() {
    const cfg = this.getConfig();
    try {
      const recordStatus = await this.sendRequest('GetRecordStatus');
      return {
        connected: true,
        configured: true,
        wsUrl: cfg.wsUrl,
        outputActive: Boolean(recordStatus.outputActive),
        outputPaused: Boolean(recordStatus.outputPaused),
        outputTimecode: recordStatus.outputTimecode || '00:00:00.000',
        outputBytes: recordStatus.outputBytes || 0
      };
    } catch (err) {
      return {
        connected: false,
        configured: cfg.hasPassword || cfg.noAuth,
        wsUrl: cfg.wsUrl,
        outputActive: false,
        message: err.message
      };
    }
  }

  async listScenes() {
    try {
      const data = await this.sendRequest('GetSceneList');
      return {
        connected: true,
        currentProgramSceneName: data.currentProgramSceneName || null,
        scenes: (data.scenes || []).map(s => ({
          sceneName: s.sceneName,
          sceneIndex: s.sceneIndex
        }))
      };
    } catch (err) {
      return {
        connected: false,
        currentProgramSceneName: null,
        scenes: [],
        message: err.message
      };
    }
  }

  async setCurrentScene(sceneName) {
    if (!sceneName) throw new Error('sceneName é obrigatório');
    await this.sendRequest('SetCurrentProgramScene', { sceneName: String(sceneName) });
    return { ok: true, currentProgramSceneName: sceneName };
  }

  async startRecording(projectId = null) {
    const res = await this.sendRequest('StartRecord');
    if (projectId) {
      storage.recordAudit({
        client: 'obs-adapter',
        tool: 'obs_start_recording',
        projectId,
        summary: 'Gravação iniciada no OBS Studio'
      });
    }
    return { ok: true, startedAt: new Date().toISOString(), ...res };
  }

  async stopRecording(projectId = null, importToProject = true) {
    const res = await this.sendRequest('StopRecord');
    let importedMedia = null;

    if (projectId && importToProject && res?.outputPath && fs.existsSync(res.outputPath)) {
      const id = safeId(projectId);
      const paths = storage.projectPaths(id);
      const ext = path.extname(res.outputPath) || '.mp4';
      const destName = `${uid('obs')}_${cleanFileName(path.basename(res.outputPath, ext))}${ext}`;
      const destPath = path.join(paths.raw, destName);
      await fsp.copyFile(res.outputPath, destPath);
      const probed = await mediaService.probeFile(destPath);
      importedMedia = { name: destName, ...probed };
    }

    if (projectId) {
      storage.recordAudit({
        client: 'obs-adapter',
        tool: 'obs_stop_recording',
        projectId,
        summary: `Gravação encerrada no OBS Studio${importedMedia ? ` e importada como ${importedMedia.name}` : ''}`
      });
    }

    return {
      ok: true,
      stoppedAt: new Date().toISOString(),
      outputPath: res?.outputPath || null,
      importedMedia
    };
  }
}

const obsAdapter = new ObsAdapter();

module.exports = {
  obsAdapter,
  ObsAdapter
};
