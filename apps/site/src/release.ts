// The latest published Tape release, read once at build time. The Site workflow builds again when a
// release is published, so the download button always points at the newest DMG.

export type Release = { version: string; dmg: string; size: number };

const API = "https://api.github.com/repos/hubertbodek/tape/releases/latest";

async function latestRelease(): Promise<Release | undefined> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  // Runners share IPs, so CI passes its token to stay clear of the unauthenticated rate limit.
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  try {
    const res = await fetch(API, { headers });
    // 404: nothing is published yet (drafts don't count).
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} ${res.statusText}`);
    const body = (await res.json()) as {
      tag_name: string;
      assets: { name: string; browser_download_url: string; size: number }[];
    };
    const dmg = body.assets.find((a) => /^Tape-.+\.dmg$/.test(a.name));
    if (!dmg) throw new Error(`release ${body.tag_name} has no Tape-<version>.dmg`);
    return { version: body.tag_name.replace(/^v/, ""), dmg: dmg.browser_download_url, size: dmg.size };
  } catch (error) {
    // A deploy without the button would hide the download, so CI stops here; offline local builds go on.
    if (process.env.CI) throw new Error(`could not read the latest release: ${(error as Error).message}`);
    console.warn(`[release] ${(error as Error).message}; showing the GitHub link instead`);
    return undefined;
  }
}

export const RELEASE = await latestRelease();
