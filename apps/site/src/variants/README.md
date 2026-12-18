# Tape landing page review

Run `npm run dev -w @tape/site` to see the current Tape landing page at `/`. Regular builds include only this page. Set `TAPE_VARIANTS=1` when running `npm run build -w @tape/site` to include the review pages under the site's usual base path. The review pages opt out of indexing and the sitemap.

## Typography

Open `/compare/type/` and click **Porównaj** to see all six samples. Pick one to try it on the whole page. Use the arrow keys or a number to switch without losing the current frame or agent view. The address keeps the selection, so `/compare/type/?font=2` opens Newsreader.

| Key | Headline            | Subtitle        |
| --- | ------------------- | --------------- |
| 1   | Bricolage Grotesque | Hanken Grotesk  |
| 2   | Newsreader          | Instrument Sans |
| 3   | Space Grotesk       | IBM Plex Mono   |
| 4   | Anton               | Space Grotesk   |
| 5   | Syne                | Manrope         |
| 0   | Geist               | Geist           |

The public page uses 2 (Newsreader and Instrument Sans). The Tape wordmark and interactive recording keep the viewer's typography across all six choices. The extra fonts for the comparison load only on the review route.

## Agent spend demo

The landing page opens in dark mode. Its six-second preview and the 24-second film show the same race between two successful requests. Both show the light dashboard in a browser on a simulated Mac desktop, starting at $48. It includes a real Tape viewer capture from an isolated library, a scripted editor conversation based on Tape MCP results, and a synthetic voiceover.

The clicks in `src/recording.ts` are 700 ms apart. The one-hour request takes 200 ms. The seven-day request takes 2.4 seconds and overwrites the chart 1.5 seconds later. The two comparison images show the same instant at 4.05 seconds, with and without a guard against stale data. The film starts that six-second recording one second after the shortcut appears.

## Earlier designs

Open `/compare/` for the four earlier designs. The gallery shows snapshots. Opening a tile loads the real page with the same 24-second demo and installation link in each design.

| Key | Page          | Design       |
| --- | ------------- | ------------ |
| 0   | `/compare/`   | Gallery      |
| 1   | `/compare/a/` | A · Cassette |
| 2   | `/compare/b/` | B · Signal   |
| 3   | `/compare/c/` | C · Bug      |
| 4   | `/compare/d/` | D · Desktop  |

The phone toggle fits a 390 × 844 viewport inside the review window. Share a specific view with a fragment such as `/compare/#c-phone`. The open button goes to the standalone page.

## Artwork

- Cassette uses an original Blender render with a still for reduced motion. The short and large movies are imported only by that route.
- Signal draws two interwoven sheets of light and a cloud of particles in WebGL 2. The two WebP stills cover reduced motion and unavailable WebGL.
- Bug uses separately rendered Blender layers for the body, eyes, and limbs. The jump sheet holds 25 poses in five rows, read left to right. The original camera frame is 1690 × 1560.
- Desktop uses two original generated wallpapers. Timeline and Network are captures of the Tape viewer with the example from the demo. The agent panel illustrates the request and response from that example.
- The eight gallery thumbnails in `review/` are reduced-motion captures at 1440 × 900 and 390 × 844. Refresh them after changing a hero. The wide images are encoded at 1040 × 650.

The locally bundled typefaces in `src/fonts/` and `src/variants/` have their SIL Open Font Licenses next to the font files.
