"""Lexical check using existing local Whisper; never emits recognized/private text."""
import hashlib
import json
import os
import re
import subprocess
import sys
import unicodedata
import numpy as np
from faster_whisper import WhisperModel

req = json.load(sys.stdin)
model = WhisperModel(req['whisperDir'], device='cpu', compute_type='int8', local_files_only=True)
def words(text):
    value = ''.join(c for c in unicodedata.normalize('NFKD', text.lower()) if not unicodedata.combining(c))
    return re.findall(r'\w+', value)
def distance(a, b):
    row = list(range(len(b)+1))
    for i, w in enumerate(a, 1):
        nxt = [i]
        for j, v in enumerate(b, 1):
            nxt.append(min(nxt[-1]+1, row[j]+1, row[j-1]+(w != v)))
        row = nxt
    return row[-1]
report = []
for item in req['items']:
    n = json.load(open(item['record'], encoding='utf-8'))
    expected = ' '.join(s['text'] for s in n['segments'])
    media = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(item['record']))), 'raw', n['mediaName'])
    before = hashlib.sha256(open(media, 'rb').read()).hexdigest()
    decoded = subprocess.run([req['ffmpeg'], '-hide_banner', '-loglevel', 'error', '-i', media, '-f', 'f32le', '-ar', '16000', '-ac', '1', 'pipe:1'], capture_output=True, check=True)
    audio = np.frombuffer(decoded.stdout, dtype='<f4')
    segments, _ = model.transcribe(audio, language='pt', beam_size=5, vad_filter=True, condition_on_previous_text=False)
    observed = ' '.join(s.text for s in segments)
    a, b = words(expected), words(observed)
    report.append(dict(label=item['label'], jobId=n['id'], expectedTextHash=hashlib.sha256(expected.encode('utf-8')).hexdigest(), targetWords=len(a), recognizedWords=len(b), normalizedWordErrorRate=distance(a,b)/max(1,len(a)), duration=len(audio)/16000, unchanged=hashlib.sha256(open(media,'rb').read()).hexdigest()==before))
print(json.dumps(dict(method='existing-local-Whisper-CPU; lexical proxy only', doesNotMeasureVoiceSimilarity=True, noTranscriptContents=True, outputs=report)))
