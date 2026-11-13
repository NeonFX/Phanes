'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, safeId } = require('../core/storage');

class RobloxDeepCoreAdapter {
  getCapabilities() {
    return {
      moduleId: 'roblox-deepcore',
      optional: true,
      description: 'Módulo opcional para geração de direção cinematográfica (CinematicDirector.luau) e sequências de tomadas no Roblox Studio.',
      features: [
        'Geração de script Luau CinematicDirector isolado com restauração automática de câmera/HUD',
        'Manifesto estruturado de shots sincronizável com gravação OBS',
        'Suporte a interpolação de FOV, splines de câmera e cues de eventos'
      ]
    };
  }

  generateCinematicDirectorScript(sequenceSpec = {}) {
    const seqName = String(sequenceSpec.sequence || 'deepcore_sequence').replace(/[^a-zA-Z0-9_]/g, '_');
    const shots = Array.isArray(sequenceSpec.shots) && sequenceSpec.shots.length
      ? sequenceSpec.shots
      : [
          {
            id: 'opening_establishing',
            durationSeconds: 5,
            camera: { mode: 'spline', fovStart: 70, fovEnd: 52, startPos: [0, 24, -45], endPos: [0, 14, -18], lookAt: [0, 8, 0] },
            actorCue: 'environment_idle',
            hideHud: true
          },
          {
            id: 'climax_reveal',
            durationSeconds: 6,
            camera: { mode: 'dolly', fovStart: 52, fovEnd: 38, startPos: [12, 9, -20], endPos: [4, 7, -11], lookAt: [0, 6, 0] },
            actorCue: 'boss_spawn',
            hideHud: true
          }
        ];

    const luau = `--[[
  DeepCore Creator Studio — CinematicDirector.luau
  Sequência: ${seqName}
  Nota: Módulo isolado para captura viewport-only. Restaura câmera, FOV e HUD ao finalizar.
]]
local TweenService = game:GetService("TweenService")
local Players = game:GetService("Players")
local StarterGui = game:GetService("StarterGui")

local CinematicDirector = {}
CinematicDirector.SequenceName = "${seqName}"
CinematicDirector.Shots = ${JSON.stringify(shots, null, 2)}

function CinematicDirector.RunSequence(cueResolver)
  local camera = workspace.CurrentCamera
  if not camera then return false, "CurrentCamera indisponível" end

  local originalCameraType = camera.CameraType
  local originalCFrame = camera.CFrame
  local originalFov = camera.FieldOfView
  local player = Players.LocalPlayer
  local playerGui = player and player:FindFirstChildOfClass("PlayerGui")
  local hiddenGuis = {}

  local ok, err = pcall(function()
    camera.CameraType = Enum.CameraType.Scriptable
    for _, shot in ipairs(CinematicDirector.Shots) do
      if shot.hideHud and playerGui then
        for _, gui in ipairs(playerGui:GetChildren()) do
          if gui:IsA("ScreenGui") and gui.Enabled then
            hiddenGuis[gui] = true
            gui.Enabled = false
          end
        end
      end

      if shot.actorCue and type(cueResolver) == "function" then
        pcall(cueResolver, shot.actorCue, shot)
      end

      local camCfg = shot.camera or {}
      local sp = camCfg.startPos or {0, 18, -32}
      local ep = camCfg.endPos or {0, 12, -16}
      local la = camCfg.lookAt or {0, 6, 0}
      local dur = tonumber(shot.durationSeconds) or 4

      local startCF = CFrame.lookAt(Vector3.new(sp[1], sp[2], sp[3]), Vector3.new(la[1], la[2], la[3]))
      local endCF = CFrame.lookAt(Vector3.new(ep[1], ep[2], ep[3]), Vector3.new(la[1], la[2], la[3]))

      camera.CFrame = startCF
      camera.FieldOfView = tonumber(camCfg.fovStart) or 70

      print(string.format("[DEEPCORE_SHOT_START] id=%s duration=%.2f", tostring(shot.id), dur))
      local tween = TweenService:Create(
        camera,
        TweenInfo.new(dur, Enum.EasingStyle.Sine, Enum.EasingDirection.InOut),
        { CFrame = endCF, FieldOfView = tonumber(camCfg.fovEnd) or 50 }
      )
      tween:Play()
      tween.Completed:Wait()
      print(string.format("[DEEPCORE_SHOT_END] id=%s", tostring(shot.id)))
    end
  end)

  -- Garantir restauração completa do estado original
  for gui, _ in pairs(hiddenGuis) do
    if gui and gui.Parent then gui.Enabled = true end
  end
  camera.FieldOfView = originalFov
  camera.CFrame = originalCFrame
  camera.CameraType = originalCameraType

  return ok, err
end

return CinematicDirector
`;

    return { sequenceName: seqName, shots, luau };
  }

  async saveCinematicPackage(projectId, sequenceSpec = {}) {
    const id = safeId(projectId);
    const paths = storage.projectPaths(id);
    const dir = path.join(paths.base, 'roblox-cinematic');
    await fsp.mkdir(dir, { recursive: true });

    const generated = this.generateCinematicDirectorScript(sequenceSpec);
    const scriptPath = path.join(dir, 'CinematicDirector.luau');
    const manifestPath = path.join(dir, 'shot-manifest.json');

    await fsp.writeFile(scriptPath, generated.luau, 'utf8');
    await fsp.writeFile(manifestPath, JSON.stringify({
      projectId: id,
      sequenceName: generated.sequenceName,
      generatedAt: new Date().toISOString(),
      shots: generated.shots
    }, null, 2), 'utf8');

    return {
      ok: true,
      projectId: id,
      sequenceName: generated.sequenceName,
      shotCount: generated.shots.length,
      scriptPath: 'roblox-cinematic/CinematicDirector.luau',
      luauFilePath: scriptPath,
      manifestPath: 'roblox-cinematic/shot-manifest.json',
      luauPreview: generated.luau.slice(0, 600)
    };
  }
}

const robloxAdapter = new RobloxDeepCoreAdapter();

module.exports = {
  robloxAdapter,
  RobloxDeepCoreAdapter
};
