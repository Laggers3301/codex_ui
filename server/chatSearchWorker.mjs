import { parentPort, workerData } from 'node:worker_threads';
import { ChatSearchStore } from './chatSearchStore.mjs';

const store = new ChatSearchStore(workerData.sourcePath, workerData.searchPath);
// A legacy database keeps working; it shrinks only when replaced by scripts/rebuild-chat-search.mjs.
parentPort.postMessage({ info: `FTS layout ${store.layout}${store.layout === 'legacy' ? ' (content copies and delete markers; rebuild offline to compact)' : ''}` });
const sync = () => void store.sync().catch(error => parentPort.postMessage({ warning: String(error) }));
parentPort.on('message', message => {
  try {
    if (message.type === 'sync') { sync(); return; }
    const result = message.type === 'threadHits'
      ? store.searchThreadHits(message.threadId, message.query, message.limit)
      : message.type === 'displayHits'
        ? store.searchDisplayHits(message.file, message.threadId, message.transferId, message.query, message.limit)
        : store.search(message.owners, message.query, message.options);
    parentPort.postMessage({ id: message.id, result });
  } catch (error) { parentPort.postMessage({ id: message.id, error: String(error) }); }
});
sync();
setInterval(sync, 2000).unref();
// Hourly: how many threads were dropped and re-imported, and why (a steady stream here means index churn).
setInterval(() => {
  const summary = store.takeClearSummary();
  if (summary) parentPort.postMessage({ info: summary });
}, 3_600_000).unref();
