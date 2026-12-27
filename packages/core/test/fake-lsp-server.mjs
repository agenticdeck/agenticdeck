// Minimal language server for tests: every line containing BROKEN is an error, WARN a warning.
// Like real ones, it reports an empty list first and the findings a bit later.
let buffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function report(uri, version, text) {
  const diagnostics = [];
  text.split('\n').forEach((line, i) => {
    const severity = line.includes('BROKEN') ? 1 : line.includes('WARN') ? 2 : null;
    if (!severity) return;
    const range = { start: { line: i, character: 0 }, end: { line: i, character: line.length } };
    diagnostics.push({ range, severity, source: 'fake', message: `bad line: ${line.trim()}` });
  });
  const publish = (list) =>
    send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: list } });
  publish([]);
  setTimeout(() => publish(diagnostics), 30);
}

function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    // A server request, as pyright sends: the client must answer it
    send({ id: 'cfg', method: 'workspace/configuration', params: { items: [{}] } });
    send({ id, result: { capabilities: { textDocumentSync: 1 } } });
  } else if (method === 'textDocument/didOpen') {
    report(params.textDocument.uri, params.textDocument.version, params.textDocument.text);
  } else if (method === 'textDocument/didChange') {
    report(params.textDocument.uri, params.textDocument.version, params.contentChanges[0].text);
  } else if (method === 'shutdown') {
    send({ id, result: null });
  } else if (method === 'exit') {
    process.exit(0);
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
    const end = headerEnd + 4 + length;
    if (buffer.length < end) return;
    const message = JSON.parse(buffer.subarray(headerEnd + 4, end).toString('utf8'));
    buffer = buffer.subarray(end);
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
