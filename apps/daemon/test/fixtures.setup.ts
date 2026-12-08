// Vitest global setup: builds the shared fixture videos once, in the main process, before any test
// worker starts. Workers then only read them, so parallel files never encode the same video at once.
import { fixtureVideo, longAudioVideo, silentVideo } from "./helpers.ts";

export default function setup(): void {
  silentVideo();
  fixtureVideo();
  longAudioVideo();
}
