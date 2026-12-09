// Reenquadramento automático (Auto-Reframe) direto no Inspetor de Vídeo, ao lado de Recorte e Câmera.
import { Badge, Section } from '../../ds/components';
import { state, type Clip } from 'legacy:store';
import { ContinuousReframe } from '../ContinuousReframe';

export function ReframeSection({ clip }: { clip: Clip; locked?: boolean }) {
  if (!state.projectId || !clip.mediaName) return null;
  return (
    <Section
      id="insp-reframe"
      title="Reenquadramento automático"
      defaultOpen={false}
      badge={<Badge tone="accent">9:16 · IA</Badge>}
    >
      <ContinuousReframe projectId={state.projectId} compact />
    </Section>
  );
}
