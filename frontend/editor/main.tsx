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
import { TranscriptPanel } from './panels/transcript/TranscriptPanel';
import { ReviewPanel } from './panels/ReviewPanel';
import { SourceMonitor } from './panels/SourceMonitor';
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
registerIsland('transcript', island(TranscriptPanel));
registerIsland('review', island(ReviewPanel));

// Toasts: o store legado passa a entregar todas as notificações ao Toaster React.
const toastHost = document.createElement('div');
toastHost.dataset.reactOwned = 'toaster';
document.body.append(toastHost);
createRoot(toastHost).render(<Toaster />);

// Monitor de origem: nasce vazio e se monta por cima do monitor do projeto quando uma mídia é aberta.
const sourceHost = document.createElement('div');
sourceHost.dataset.reactOwned = 'source-monitor-root';
document.body.append(sourceHost);
createRoot(sourceHost).render(<TooltipProvider><SourceMonitor /></TooltipProvider>);
setToastSink(({ message, tone, key, action, sticky }) => pushToast({ message, tone, key, action, sticky }));

// Editor de textos (página Textos): pedaço separado, carregado só quando a página abre um texto.
export const loadWriter = () => import('./writer');

export const reactLayerVersion = 2;
