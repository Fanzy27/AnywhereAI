import { HubClient } from './client'
import { getHub } from './hub'
import { selectDocBackend } from './docBackend'

/** The app-wide client: reads the hub config on every request. */
export const hubClient = new HubClient({ hub: getHub })
export const docBackend = () => selectDocBackend(() => hubClient)
export * from './hub'
export * from './client'
