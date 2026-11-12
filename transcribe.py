"""Offline transcript generator for DeepCore Creator Studio.
Requires: pip install faster-whisper
Usage: python transcribe.py <media_dir> <project_dir>
"""
import sys
from pathlib import Path

MEDIA_EXT = {'.mp4', '.mkv', '.mov', '.webm', '.avi', '.m4a', '.mp3', '.wav'}

def fmt_srt(seconds):
    ms = round(float(seconds) * 1000)
    hours, ms = divmod(ms, 3_600_000)
    minutes, ms = divmod(ms, 60_000)
    secs, ms = divmod(ms, 1000)
    return f'{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}'

def main():
    if len(sys.argv) != 3:
        raise SystemExit('Uso: transcribe.py <media_folder> <project_folder>')
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        raise SystemExit('faster-whisper não instalado. Execute: python -m pip install faster-whisper')
    media_dir, target_dir = map(Path,sys.argv[1:3])
    tracks = sorted(x for x in media_dir.iterdir() if x.is_file() and x.suffix.lower() in MEDIA_EXT)
    if not tracks:
        raise SystemExit('Nenhum vídeo ou áudio encontrado.')
    import os
    model_name=os.environ.get('DEEPCORE_WHISPER_MODEL', 'small')
    device=os.environ.get('DEEPCORE_WHISPER_DEVICE', 'cpu')
    compute='float16' if device == 'cuda' else 'int8'
    print(f'Carregando faster-whisper {model_name} ({device}, {compute})',flush=True)
    model=WhisperModel(model_name,device=device,compute_type=compute)
    transcript=[]
    all_srt=[]
    count=0
    for track in tracks:
        print(f'Transcrevendo {track.name}',flush=True)
        segments,_=model.transcribe(str(track),beam_size=3,vad_filter=True)
        transcript.append(f'\n### Arquivo: {track.name}\n')
        srt=[]
        srt_index=0
        for seg in segments:
            text=seg.text.strip()
            if not text:continue
            count+=1
            transcript.append(f'[{seg.start:.2f}-{seg.end:.2f}] {text}\n')
            srt_index+=1
            srt.append(f'{srt_index}\n{fmt_srt(seg.start)} --> {fmt_srt(seg.end)}\n{text}\n\n')
        sub_name=f'{track.stem}.srt'
        (target_dir/sub_name).write_text(''.join(srt),encoding='utf-8')
        all_srt.append(sub_name)
    (target_dir/'transcript.txt').write_text(''.join(transcript),encoding='utf-8')
    if len(all_srt)==1:
        (target_dir/'transcript.srt').write_text((target_dir/all_srt[0]).read_text(encoding='utf-8'),encoding='utf-8')
    print(f'Transcrição salva: {count} segmentos',flush=True)
if __name__=='__main__': main()
