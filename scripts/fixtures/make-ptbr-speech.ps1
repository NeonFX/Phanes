# Gera fala sintética em PT-BR com o instante real de cada palavra (voz do Windows, sem rede).
# Uso: powershell -File make-ptbr-speech.ps1 -Text roteiro.txt -Out fala.wav [-Rate 0] [-Voice "Microsoft Maria Desktop"]
# Linhas em branco do roteiro viram pausas de 900 ms; "[pausa 400]" numa linha vira uma pausa desse tamanho.
# Saída: fala.wav (16 kHz mono, a taxa nativa da voz: nela a posição informada é exata) e fala.words.json [{ word, start, char }] com o início de cada palavra.
param([Parameter(Mandatory=$true)][string]$Text, [Parameter(Mandatory=$true)][string]$Out, [int]$Rate = 0, [string]$Voice = '')
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { $synth.SelectVoice($Voice) } else {
  $pt = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'pt-BR' } | Select-Object -First 1
  if (-not $pt) { Write-Error 'Nenhuma voz pt-BR instalada no Windows'; exit 2 }
  $synth.SelectVoice($pt.VoiceInfo.Name)
}
$synth.Rate = $Rate
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth.SetOutputToWaveFile($Out, $fmt)
$pb = New-Object System.Speech.Synthesis.PromptBuilder([System.Globalization.CultureInfo]::GetCultureInfo('pt-BR'))
$full = ''
foreach ($line in [System.IO.File]::ReadAllLines($Text, [System.Text.Encoding]::UTF8)) {
  $t = $line.Trim()
  if (-not $t) { $pb.AppendBreak([TimeSpan]::FromMilliseconds(900)); continue }
  if ($t -match '^\[pausa (\d+)\]$') { $pb.AppendBreak([TimeSpan]::FromMilliseconds([int]$Matches[1])); continue }
  $pb.AppendText($t + ' ')
  $full += $t + ' '
}
$words = New-Object System.Collections.ArrayList
$handler = [System.EventHandler[System.Speech.Synthesis.SpeakProgressEventArgs]]{ param($s, $e)
  [void]$words.Add([pscustomobject]@{ word = $e.Text; start = [math]::Round($e.AudioPosition.TotalSeconds, 3); char = $e.CharacterPosition }) }
$synth.add_SpeakProgress($handler)
$synth.Speak($pb)
$synth.SetOutputToNull()
$synth.Dispose()
$json = $words | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText(($Out -replace '\.wav$', '.words.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
[System.IO.File]::WriteAllText(($Out -replace '\.wav$', '.txt'), $full.Trim(), (New-Object System.Text.UTF8Encoding($false)))
Write-Output ("OK " + $words.Count + " palavras -> " + $Out)
