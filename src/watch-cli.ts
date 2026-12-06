import { WatchStore, watchDatabasePath } from './watch-store.js';

const usage = 'Usage: x-search-mcp watch add "<query>" --every-minutes <5–1440> --runs <1–48> | watch list | watch remove <id>';

export function runWatchCommand(args: string[]) {
  const [command, value, ...options] = args;
  if (command === '--help' || command === 'help') { console.log(usage); return; }
  const commandValid = (command === 'add' && value && options.length === 4)
    || (command === 'remove' && value && !options.length)
    || (command === 'list' && value === undefined);
  if (!commandValid) throw new Error(usage);
  const store = new WatchStore(watchDatabasePath());
  try {
    switch (command) {
      case 'list':
        console.log(JSON.stringify(store.list(), null, 2));
        break;
      case 'add': {
        const [flag1, value1, flag2, value2] = options;
        const flags = new Map([[flag1, value1], [flag2, value2]]);
        const every = flags.get('--every-minutes');
        const runs = flags.get('--runs');
        if (!every || !runs || !/^\d+$/.test(every) || !/^\d+$/.test(runs)) throw new Error(usage);
        console.log(JSON.stringify(store.add(value, Number(every), Number(runs)), null, 2));
        break;
      }
      case 'remove':
        if (!store.remove(value)) throw new Error('Watch not found.');
        console.log(JSON.stringify({ removed: value }));
        break;
    }
  } finally {
    store.close();
  }
}
