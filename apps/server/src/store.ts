// The server's library: the daemon's RecordingStore on <data>/recordings, plus what only a server does. Recordings
// arrive from the Mac file by file (uploads.ts) and are named by id: a Mac's number (tape://42) names different
// recordings in different libraries, so it is never stored here and never resolved.
import { RecordingNotFoundError, RecordingStore, RefError, parseRecordingRef, type ParsedRecordingRef } from "@tape/daemon/store";
import type { RecordingMeta } from "@tape/daemon/types";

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
    try {
      return await super.resolve(parsed);
    } catch (err) {
      if (err instanceof RecordingNotFoundError && parsed.target.kind === "id") {
        throw new RecordingNotFoundError(
          `Recording ${parsed.target.id} is not on this Tape Server. It was not sent from the owner's Mac yet ` +
            "(in Manual mode, Send & copy ref sends it; the Mac may also be offline), or it was deleted here, by hand or " +
            "by the server's retention. Sending it again from the Mac brings it back under the same ref.",
        );
      }
      throw err;
    }
  }
}
