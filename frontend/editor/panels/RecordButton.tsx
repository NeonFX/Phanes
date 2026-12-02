// "Gravar" na barra do editor: tela (com câmera e microfone, pelo Screen Studio) ou narração por cima do vídeo.
// Enquanto a captura roda, o botão vira o estado dela ("● Gravando 1:23") e reabre o painel.
import { lazy, Suspense, useEffect, useState } from 'react';
import { isTauriDesktop, tauriInvoke } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { Button, Spinner } from '../ds/components';
import { Modal, Popover } from '../ds/overlays';
import { Icon } from '../ds/Icon';
import { VoiceRecorder } from './VoiceRecorder';
import type { CaptureState } from './ScreenStudio';

const ScreenStudio = lazy(() => import('./ScreenStudio').then(m => ({ default: m.ScreenStudio })));

/** A casa pede "abrir o gravador" ao criar um projeto pelo cartão Gravar; o editor atende uma vez. */
export const OPEN_RECORDER_KEY = 'cs-open-recorder';

const clock = (sec = 0) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function useCaptureStatus() {
  const [status, setStatus] = useState<CaptureState>({ state: 'idle' });
  useEffect(() => {
    if (!isTauriDesktop()) return;
    let live = true, running = false;
    const poll = async () => {
      if (running) return;
      running = true;
      try {
        const data = await tauriInvoke<CaptureState>('screen_session', { action: 'status' });
        if (live) setStatus(prev => prev.state === data.state && prev.id === data.id && prev.elapsed === data.elapsed ? prev : data);
      } catch { /* backend do desktop ainda inicializando */ }
      finally { running = false; }
    };
    const timer = window.setInterval(() => void poll(), 1000);
    void poll();
    return () => { live = false; clearInterval(timer); };
  }, []);
  return [status, setStatus] as const;
}

export function RecordButton() {
  const projectId = useEditorState(['project'], s => s.projectId);
  const [status, setStatus] = useCaptureStatus();
  const [menu, setMenu] = useState(false);
  const [screen, setScreen] = useState(false);
  const [voice, setVoice] = useState(false);
  const desktop = isTauriDesktop();
  const active = status.state === 'recording' || status.state === 'paused' || status.state === 'preview';

  useEffect(() => {
    if (!projectId) return;
    let wanted = '';
    try { wanted = sessionStorage.getItem(OPEN_RECORDER_KEY) || ''; } catch {}
    if (wanted !== projectId) return;
    try { sessionStorage.removeItem(OPEN_RECORDER_KEY); } catch {}
    if (desktop) setScreen(true); else setVoice(true);
  }, [projectId, desktop]);

  const pick = (which: 'screen' | 'voice') => { setMenu(false); if (which === 'screen') setScreen(true); else setVoice(true); };

  return <>
    {active
      ? <Button size="sm" variant="danger" className="cs-record is-live" onClick={() => setScreen(true)} title="Abrir o painel da gravação">
        <span className="cs-record__dot" aria-hidden="true" />
        {status.state === 'recording' ? `Gravando ${clock(status.elapsed)}` : status.state === 'paused' ? 'Pausada' : 'Prévia'}
      </Button>
      : <Popover open={menu} onOpenChange={setMenu} width={240} trigger={
        <Button size="sm" variant="ghost" className="cs-record" title="Gravar tela, câmera ou narração">
          <span className="cs-record__dot" aria-hidden="true" />Gravar
        </Button>}>
        <div className="cs-menu-list" role="menu">
          <button type="button" role="menuitem" className="cs-menu__item" disabled={!desktop} onClick={() => pick('screen')}
            title={desktop ? 'Tela inteira, janela ou área, com câmera e microfone' : 'Disponível no app de desktop'}>
            <span className="cs-menu__icon"><Icon name="screen" size={14} /></span><span>Tela e câmera</span>{!desktop && <span className="cs-menu__note">só no app</span>}
          </button>
          <button type="button" role="menuitem" className="cs-menu__item" onClick={() => pick('voice')} title="Grave a narração ouvindo o vídeo">
            <span className="cs-menu__icon"><Icon name="mic" size={14} /></span><span>Narração</span>
          </button>
        </div>
      </Popover>}
    {screen && projectId && <Modal open onOpenChange={o => { if (!o) setScreen(false); }} title="Gravar tela" width={800}>
      <div className="cs-advanced">
        <Suspense fallback={<Spinner />}>
          <ScreenStudio projectId={projectId} status={status} onStatus={setStatus} close={() => setScreen(false)} />
        </Suspense>
      </div>
    </Modal>}
    {voice && <VoiceRecorder open={voice} onOpenChange={setVoice} />}
  </>;
}
