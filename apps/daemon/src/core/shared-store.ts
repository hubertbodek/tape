// The library as an agent on another machine sees it: the same recordings under the same refs, without the one being
// recorded. On this Mac an agent may look at a running recording; over the network that would be a live feed of the
// user's screen and requests, so it stays out of reach until they stop it.
import { RecordingNotFoundError, RecordingStore, type ParsedRecordingRef } from "./store.ts";
import type { RecordingMeta } from "./types.ts";

export class RecordingInProgressError extends RecordingNotFoundError {
  constructor() {
    super("This recording is still in progress on the Mac. Try again after the user stops it.");
    this.name = "RecordingInProgressError";
  }
}

export class SharedStore extends RecordingStore {
  private readonly library: RecordingStore;

  constructor(library: RecordingStore, home: string) {
    super(home);
    this.library = library;
  }

  /** Every read goes through here: list() drops a recording whose meta cannot be read, and resolve() reads or lists. */
  override async readMeta(id: string): Promise<RecordingMeta> {
    const meta = await super.readMeta(id);
    if (meta.status === "recording") throw new RecordingInProgressError();
    return meta;
  }

  override async resolve(ref: string | ParsedRecordingRef): Promise<{ meta: RecordingMeta; parsed: ParsedRecordingRef }> {
    try {
      return await super.resolve(ref);
    } catch (err) {
      // By number, the running recording is only missing from the list; say why instead of "not found".
      if (err instanceof RecordingNotFoundError && (await this.isRunning(ref))) throw new RecordingInProgressError();
      throw err;
    }
  }

  private async isRunning(ref: string | ParsedRecordingRef): Promise<boolean> {
    const found = await this.library.resolve(ref).catch(() => null);
    return found?.meta.status === "recording";
  }
}
