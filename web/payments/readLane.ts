// One automatic read and one overtaking user read. Never queue actions behind network I/O.
export class ReadLane {
  private revision = 0
  private pending = 0

  invalidate() {
    this.revision++
  }

  async read<T>(
    request: () => Promise<T>,
    accept: (value: T) => void,
    fail: (error: unknown, latest: boolean) => void,
    refused: (notice: string) => void,
  ) {
    if (this.pending >= 2) {
      refused('Checks already in progress. Try again in a moment.')
      return
    }

    const revision = ++this.revision
    this.pending++

    try {
      const value = await request()

      if (revision === this.revision) accept(value)
    } catch (error) {

      // Even a superseded read can report session expiry.
      fail(error, revision === this.revision)
    } finally {
      this.pending--
    }
  }
}
