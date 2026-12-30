import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startDaemon } from './server/start-server.js';

export * from './db/database.js';
export * from './runtime/session-manager.js';
export * from './runtime/native-service.js';
export * from './runtime/chat-sync.js';
export * from './runtime/git-state.js';
export * from './runtime/push-notifications.js';
export * from './runtime/audit-log.js';
export * from './server/app.js';
export * from './server/local-auth.js';
export * from './server/request-guard.js';
export * from './server/start-server.js';
export * from './server/remote-access.js';

const isDirectRun =
  typeof import.meta?.url === 'string' &&
  import.meta.url.startsWith('file:') &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  startDaemon({ cliUpdateChecks: true, githubLogin: true })
    .then((daemon) => {
      console.log(`AgenticDeck daemon listening on ${daemon.url}`);
      const shutdown = async () => {
        await daemon.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start AgenticDeck daemon:', err);
      process.exit(1);
    });
}
