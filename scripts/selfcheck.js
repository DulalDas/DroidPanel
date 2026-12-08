// Loads every module without starting a server. Used by self-update to prove
// a new version at least starts before it replaces the old one.
import { buildHandler } from '../src/server.js';
buildHandler();
console.log('selfcheck ok');
process.exit(0);
