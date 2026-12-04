import { NOW as DEMO_NOW } from '../data/mock'
import { getHub } from './api/hub'
export const currentTime = () => (getHub() ? new Date() : new Date(DEMO_NOW.getTime()))
export const NOW: Date = new Proxy(DEMO_NOW, {
  get(_target, prop) {
    const d = currentTime()
    const v = Reflect.get(d, prop, d)
    return typeof v === 'function' ? v.bind(d) : v
  },
})
export const ymd = (offset: number) => {
  const d = new Date(currentTime().getTime())
  d.setDate(d.getDate() + offset)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}
