/** Public exports for testing and other packages. */
export { Hub } from './hub/hub.ts'
export { SessionStore } from './store/sessions.ts'
export { AuthService, type Principal, type Role } from './auth/service.ts'
export { Fanout } from './hub/fanout.ts'
export { Db, runMigrations, MIGRATIONS_DIR } from './db/pool.ts'
export { startEmbedded } from './db/embedded.ts'
export { loadConfig, validateDataDir } from './config.ts'
export { buildServer } from './http/server.ts'
