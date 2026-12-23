/** User-facing memory failures and small error helpers. */

export class MemoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MemoryError"
  }
}

export class MemoryIndexBusyError extends MemoryError {
  constructor() {
    super("Memory index is busy; try memory_rebuild again.")
    this.name = "MemoryIndexBusyError"
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
