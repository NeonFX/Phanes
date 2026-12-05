'use strict';
// Processo de UM trecho da exportação em paralelo (frame-exporter.exportParallel): compõe os quadros [from, to)
// com o mesmo compositor e codifica só o vídeo; o processo principal junta os trechos e o áudio sem recodificar.
// Não abre o banco do programa: caminhos e tamanhos das mídias chegam resolvidos no pedido.
process.on('disconnect', () => process.exit(3)); // o processo principal saiu ou cancelou
process.once('message', async msg => {
  if (!msg || msg.type !== 'start' || !msg.req) return process.exit(2);
  const total = msg.req.to - msg.req.from;
  try {
    const r = await require('./frame-exporter').renderSegment(msg.req, n => { if (n % 3 === 0 && n < total) process.send({ type: 'progress', rendered: n }); });
    process.send({ type: 'progress', rendered: total });
    process.send({ type: 'done', ...r }, () => process.exit(0));
  } catch (err) {
    process.send({ type: 'error', message: String(err?.message || err).slice(0, 1200) }, () => process.exit(1));
  }
});
