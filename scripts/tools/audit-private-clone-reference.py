"""Local diagnostic: emits numerical evidence only, never audio or transcript contents."""
import hashlib
import json
import os
import re
import sys
import unicodedata
import wave

req = json.load(sys.stdin)
profile_id = req['profileId']
assert re.fullmatch(r'[\w-]{1,100}', profile_id)
directory = os.path.join(req['root'], 'voices')
profile_file = os.path.join(directory, profile_id + '.json')
audio_file = os.path.join(directory, profile_id + '.wav')
profile_bytes = open(profile_file, 'rb').read()
p = json.loads(profile_bytes)
audio_hash = hashlib.sha256(open(audio_file, 'rb').read()).hexdigest()
with wave.open(audio_file, 'rb') as f:
    channels, rate, frames, width = f.getnchannels(), f.getframerate(), f.getnframes(), f.getsampwidth()
    pcm = f.readframes(frames)
import numpy as np
assert width == 2
samples = np.frombuffer(pcm, dtype='<i2').astype(np.float64) / 32768
report = dict(profileId=profile_id, referenceHash=audio_hash, hashMatchesProfile=audio_hash == p['referenceHash'],
              profileMetadataHash=hashlib.sha256(profile_bytes).hexdigest(), duration=frames/rate, sampleRate=rate, channels=channels,
              peak=float(np.max(np.abs(samples))), rms=float(np.sqrt(np.mean(samples**2))), clippingFraction=float(np.mean(np.abs(samples) >= .999)),
              quietFraction=float(np.mean(np.abs(samples) < .003)), transcriptCharacters=len(p.get('referenceText', '')), authorized=p.get('consent', {}).get('authorized') is True)
if req.get('whisperDir'):
    from faster_whisper import WhisperModel
    model = WhisperModel(req['whisperDir'], device='cpu', compute_type='int8', local_files_only=True)
    mono = samples.reshape(-1, channels).mean(axis=1)
    resampled = np.interp(np.arange(round(len(mono) * 16000 / rate)) * rate / 16000, np.arange(len(mono)), mono).astype(np.float32)
    segments, info = model.transcribe(resampled, language='pt', beam_size=5, vad_filter=True, condition_on_previous_text=False)
    detected = ' '.join(s.text for s in segments)
    def tokens(value):
        value = ''.join(c for c in unicodedata.normalize('NFKD', value.lower()) if not unicodedata.combining(c))
        return re.findall(r'\w+', value)
    reference, observed = tokens(p.get('referenceText', '')), tokens(detected)
    row = list(range(len(observed) + 1))
    for i, word in enumerate(reference, 1):
        new = [i]
        for j, other in enumerate(observed, 1):
            new.append(min(new[-1]+1, row[j]+1, row[j-1]+(word != other)))
        row = new
    report['transcriptCheck'] = dict(method='existing-local-Whisper-CPU; numerical comparison, not human certification', referenceWords=len(reference), recognizedWords=len(observed), normalizedWordErrorRate=row[-1]/max(1, len(reference)), language=info.language, languageProbability=info.language_probability)
assert hashlib.sha256(open(audio_file, 'rb').read()).hexdigest() == audio_hash
assert open(profile_file, 'rb').read() == profile_bytes
print(json.dumps(report))
