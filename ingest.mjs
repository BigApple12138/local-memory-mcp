// Backward-compatible CLI shim -> src/ingest.mjs
import { syncAll } from './src/ingest.mjs';
const full = process.argv.includes('--full');
console.log(JSON.stringify(syncAll({ full }), null, 2));
