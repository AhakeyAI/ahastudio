import { parentPort, workerData } from 'node:worker_threads';
import { readDocument, buildDocumentPacket } from './document-evidence.js';
import { readOffice } from './office/ooxml-reader.js';

async function run() {
  const { descriptor, source, converted, workspace, selection, checkConversion } = workerData;
  const bytes = Buffer.from(source);
  if (checkConversion) await readOffice(bytes, true);
  if (selection)
    return buildDocumentPacket(descriptor, workspace, bytes, selection, converted && Buffer.from(converted));
  return readDocument(descriptor, bytes);
}
void run()
  .then((value) => parentPort!.postMessage({ value }))
  .catch((error) =>
    parentPort!.postMessage({ error: error instanceof Error ? error.message : '无法解析文档' }),
  );
