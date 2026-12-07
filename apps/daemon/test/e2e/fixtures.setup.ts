// Vitest global setup for the e2e suites: they only use the silent video.
import { silentVideo } from "../helpers.ts";

export default function setup(): void {
  silentVideo();
}
