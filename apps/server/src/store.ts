// The server's library: the daemon's RecordingStore on <data>/recordings, plus what only a server does. Recordings
// arrive from the Mac file by file (uploads.ts) and are named by id: a Mac's number (tape://42) names different
// recordings in different libraries, so it is never stored here and never resolved.
import { RecordingStore, RefError, parseRecordingRef, type ParsedRecordingRef } from "../../daemon/src/core/store.ts";
import type { RecordingMeta } from "../../daemon/src/core/types.ts";

export class ServerStore extends RecordingStore {
  readonly data: string;

  constructor(data: string) {
    super(data);
    this.data = data;
  }

  override async resolve(ref: string | ParsedRecordingRef): Promise<{ meta: RecordingMeta; parsed: ParsedRecordingRef }> {
    const parsed = typeof ref === "string" ? parseRecordingRef(ref) : ref;
    if (parsed.target.kind === "number") {
      throw new RefError(
        `tape://${parsed.target.number} is a number from one Mac's library, and this Tape Server names recordings by id. ` +
          "Ask for the recording's tape://r/<id> ref (Copy ref in Tape, once the recording is on the server), or call list_recordings.",
      );
    }
    return super.resolve(parsed);
  }
}
