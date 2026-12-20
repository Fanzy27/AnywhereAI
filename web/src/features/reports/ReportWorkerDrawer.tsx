/**
 * Backwards-compatible alias delegating to the microkernel `KernelWorkerRunsDrawer`.
 * All worker session inspection now lives permanently in the microkernel (`features/kernel/KernelWorkerRunsDrawer.tsx`).
 */
export { KernelWorkerRunsDrawer as ReportWorkerDrawer } from '../kernel/KernelWorkerRunsDrawer'
