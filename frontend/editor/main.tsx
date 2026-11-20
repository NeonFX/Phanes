// Ponto de entrada da camada React do editor.
// Registra ilhas (componentes donos exclusivos de um hospedeiro DOM) no registro legado `islands.js`
// e instala adaptadores (toasts). Carregado dinamicamente por main.js; se falhar, o editor legado segue.
import { StrictMode, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { registerIsland } from 'legacy:islands';
import { setToastSink } from 'legacy:store';
import { TooltipProvider } from './ds/components';
import { Toaster, pushToast } from './ds/overlays';
import { Topbar } from './panels/Topbar';
import { MediaLibrary } from './panels/MediaLibrary';
import { Inspector } from './panels/inspector/Inspector';
import { TranscriptEditor } from './panels/TranscriptEditor';
import { TranscriptPanel } from './panels/transcript/TranscriptPanel';
import './ds/ds.css';

function island<P extends object>(Component: ComponentType<P>) {
  return (el: HTMLElement, initial: P) => {
    const root = createRoot(el);
    let props = initial;
    const render = () => root.render(<StrictMode><TooltipProvider><Component {...props} /></TooltipProvider></StrictMode>);
    render();
    return {
      update(next: P) { props = { ...props, ...next }; render(); },
      unmount() { root.unmount(); }
    };
  };
}

registerIsland('topbar', island(Topbar));
registerIsland('media-library', island(MediaLibrary));
registerIsland('audio-library', island(MediaLibrary));
registerIsland('inspector', island(Inspector));
registerIsland('transcript-editor', island(TranscriptEditor));
registerIsland('transcript', island(TranscriptPanel));

// Toasts: o store legado passa a entregar todas as notificações ao Toaster React.
const toastHost = document.createElement('div');
toastHost.dataset.reactOwned = 'toaster';
document.body.append(toastHost);
createRoot(toastHost).render(<Toaster />);
setToastSink(({ message, tone }) => pushToast({ message, tone }));

export const reactLayerVersion = 2;
